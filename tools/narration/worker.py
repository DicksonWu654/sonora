import os, sys, json, re, time, hashlib, unicodedata, struct, math, tempfile
from pathlib import Path
from audio_cache import AudioCache

HOME = Path(os.environ.get('NARRATION_HOME', Path.home() / '.cache' / 'sonora'))
MODEL = HOME / 'narration-model'
CACHE = HOME / 'narration-audio'
CACHE_STORE = AudioCache(CACHE)
CACHE_STORE.prune(force=True)
REVISION = 'f3ff3571791e39611d31c381e3a41a3af07b4987'
VERSION = 'kokoro-0.9.4-books-3'
VOICES = ('af_heart', 'af_bella')
os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
os.environ['TOKENIZERS_PARALLELISM'] = 'false'
protocol = sys.stdout
sys.stdout = sys.stderr
import espeakng_loader
os.environ['PHONEMIZER_ESPEAK_LIBRARY'] = espeakng_loader.get_library_path()
os.environ['ESPEAK_DATA_PATH'] = espeakng_loader.get_data_path()
import torch
import soundfile as sf
import numpy as np
from kokoro import KModel, KPipeline
import spacy
if not spacy.util.is_package('en_core_web_sm'):
    raise RuntimeError('Local English language assets missing. Run npm run narration:setup.')
torch.set_num_threads(max(1, min(4, int(os.environ.get('NARRATION_THREADS', '4')))))
device = os.environ.get('NARRATION_DEVICE', 'cpu')
if device not in ('cpu', 'cuda'):
    raise ValueError('NARRATION_DEVICE must be cpu or cuda.')
if device == 'cuda' and not torch.cuda.is_available():
    raise RuntimeError('CUDA was requested but is unavailable in this runtime.')
model = KModel(repo_id='hexgrad/Kokoro-82M', config=str(MODEL / 'config.json'), model=str(MODEL / 'kokoro-v1_0.pth')).to(device).eval()
pipeline = KPipeline(lang_code='a', repo_id='hexgrad/Kokoro-82M', model=model)
for voice in VOICES:
    pipeline.voices[voice] = torch.load(MODEL / 'voices' / (voice + '.pt'), map_location='cpu', weights_only=True)
CACHE.mkdir(parents=True, exist_ok=True)

def emit(value):
    protocol.write(json.dumps(value, ensure_ascii=True) + '\n')
    protocol.flush()

def utf16_len(text):
    return len(text.encode('utf-16-le')) // 2

def canonical(text):
    out, positions = '', []
    for i, c in enumerate(text):
        normalized = unicodedata.normalize('NFKC', c).translate(str.maketrans({'’':"'", '‘':"'", '“':'"', '”':'"', '–':'-', '—':'-'}))
        out += normalized
        positions.extend([i] * len(normalized))
    return out, positions

PRONUNCIATIONS = {'nm':'nanometers', 'µm':'micrometers', 'μm':'micrometers', 'GHz':'gigahertz', 'MHz':'megahertz', 'kHz':'kilohertz', 'SiO₂':'silicon dioxide', 'SiO2':'silicon dioxide'}
pronunciation_cache = {}
def prepare_tokens(text):
    _, tokens = pipeline.g2p(text)
    normalized, positions = canonical(text)
    cursor = 0
    locations = {}
    for token in tokens:
        key, _ = canonical(token.text)
        at = normalized.find(key, cursor) if key else -1
        if at >= 0:
            begin, end = positions[at], positions[at + len(key) - 1] + 1
            locations[id(token)] = (utf16_len(text[:begin]), utf16_len(text[begin:end]))
            cursor = at + len(key)
        spoken = PRONUNCIATIONS.get(token.text)
        if not spoken and re.fullmatch(r'\d+(?:\.\d+)?[–−]\d+(?:\.\d+)?%?', token.text):
            spoken = re.sub('[–−]', ' to ', token.text)
        if spoken:
            if spoken not in pronunciation_cache:
                pronunciation_cache[spoken] = pipeline.g2p(spoken)[0]
            token.phonemes = pronunciation_cache[spoken]
        if token.phonemes and len(token.phonemes) > 480:
            raise ValueError('A word is too long to narrate safely. Choose a shorter passage.')
    return tokens, locations

def speech_batches(tokens):
    if all(len(phonemes) <= 510 for _, phonemes, _ in pipeline.en_tokenize(tokens)):
        return [tokens]
    batches, current, size = [], [], 0
    for token in tokens:
        cost = len(token.phonemes or '') + 1
        if current and size + cost > 400:
            batches.append(current)
            current, size = [], 0
        current.append(token)
        size += cost
    if current:
        batches.append(current)
    if any(len(phonemes) > 510 for batch in batches for _, phonemes, _ in pipeline.en_tokenize(batch)):
        raise ValueError('Passage exceeds the local model chunk limit.')
    return batches

def _read_cache(key, text, voice):
    try:
        with CACHE_STORE.open(key, '.wav') as file:
            size = os.fstat(file.fileno()).st_size
            header = file.read(44)
        if len(header) != 44 or header[:4] != b'RIFF' or header[8:16] != b'WAVEfmt ' or header[36:40] != b'data':
            return None
        if size <= 44 or struct.unpack_from('<I', header, 4)[0] != size - 8 or struct.unpack_from('<I', header, 40)[0] != size - 44:
            return None
        if struct.unpack_from('<HHI', header, 20) != (1, 1, 24000) or struct.unpack_from('<H', header, 34)[0] != 16:
            return None
        with CACHE_STORE.open(key, '.json') as file:
            data = json.load(file)
        duration = (size - 44) / 48000
        if data.get('voice') != voice or data.get('audioUrl') != '/api/narration/audio/' + key + '.wav' or not isinstance(data.get('duration'), (int, float)) or not math.isfinite(data['duration']) or abs(data['duration'] - duration) > .001:
            return None
        words = data.get('words')
        if not isinstance(words, list):
            return None
        last = -1
        for word in words:
            start, end, offset, length = (word.get(field) for field in ('start', 'end', 'textOffset', 'length'))
            if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in (start, end)) or not 0 <= start < end <= duration or start < last:
                return None
            if type(offset) is not int or type(length) is not int or offset < 0 or length <= 0 or offset + length > utf16_len(text):
                return None
            last = start
        CACHE_STORE.touch(key)
        data['cached'] = True
        return data
    except (OSError, ValueError, TypeError, AttributeError, struct.error):
        return None

def read_cache(key, text, voice):
    with CACHE_STORE.use(key):
        return _read_cache(key, text, voice)

def render(text, voice):
    if not isinstance(text, str) or not text.strip() or len(text) > 4000 or '\x00' in text:
        raise ValueError('Provide between 1 and 4000 characters of lesson text.')
    if voice not in VOICES:
        raise ValueError('Unknown local voice.')
    key = hashlib.sha256(json.dumps([VERSION, REVISION, voice, text], ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
    with CACHE_STORE.use(key):
        result = render_locked(key, text, voice)
        if not result['cached']:
            CACHE_STORE.prune()
        return result

def speech_range(audio):
    frame = 120
    count = min(24000, len(audio)) // frame * frame
    if not count:
        return 0, len(audio)
    leading = np.flatnonzero(np.mean(audio[:count].reshape(-1, frame) ** 2, axis=1) > 0.001 ** 2)
    trailing = np.flatnonzero(np.mean(audio[-count:].reshape(-1, frame) ** 2, axis=1) > 0.001 ** 2)
    first = max(0, int(leading[0]) * frame - 144) if leading.size else 0
    last = len(audio) - count + (int(trailing[-1]) + 1) * frame + 216 if trailing.size else len(audio)
    return (first, min(last, len(audio))) if last > first else (0, len(audio))

def render_locked(key, text, voice):
    metadata_file, audio_file = CACHE / (key + '.json'), CACHE / (key + '.wav')
    cached = _read_cache(key, text, voice)
    if cached is not None:
        return cached
    began = time.monotonic()
    tokens, locations = prepare_tokens(text)
    batches = speech_batches(tokens)
    words, chunks, offset = [], [], 0.0
    with torch.inference_mode():
        segments = iter(result for batch in batches for result in pipeline.generate_from_tokens(batch, voice=voice, speed=1))
        result = next(segments, None)
        while result is not None:
            if len(result.phonemes) > 510:
                raise ValueError('Passage exceeds the local model chunk limit.')
            audio = result.audio.detach().cpu().numpy()
            following = next(segments, None)
            first, last = speech_range(audio) if chunks or following is not None else (0, len(audio))
            if not chunks:
                first = 0
            if following is None:
                last = len(audio)
            start_time, end_time = first / 24000, last / 24000
            for token in result.tokens or []:
                if token.start_ts is None or token.end_ts is None or not any(c.isalnum() for c in token.text):
                    continue
                location = locations.get(id(token))
                if location is None:
                    continue
                start = offset + max(0, min(end_time, float(token.start_ts)) - start_time)
                end = offset + max(0, min(end_time, float(token.end_ts)) - start_time)
                if end > start:
                    words.append({'start':round(start, 5), 'end':round(end, 5), 'textOffset':location[0], 'length':location[1]})
            chunks.append(audio[first:last])
            offset += (last - first) / 24000
            if following is not None and re.search(r"""[.!?…]["'”’)\]]*$""", result.graphemes):
                chunks.append(np.zeros(2880, dtype=audio.dtype))
                offset += 0.12
            result = following
    if not chunks:
        raise ValueError('No readable words were found in this passage.')
    audio = np.concatenate(chunks)
    result = {'audioUrl':'/api/narration/audio/' + key + '.wav', 'words':words, 'duration':len(audio)/24000, 'voice':voice, 'cached':False, 'generationSeconds':round(time.monotonic()-began, 3), 'engine':'Kokoro 0.9.4', 'timing':'model-derived'}
    metadata = json.dumps(result).encode()
    if 44 + len(audio) * 2 + len(metadata) > CACHE_STORE.max_bytes:
        raise ValueError('Passage exceeds SONORA_AUDIO_CACHE_MB; increase the cache limit.')
    temporary = []
    try:
        with tempfile.NamedTemporaryFile(dir=CACHE, prefix=key + '.', suffix='.wav.tmp', delete=False) as file:
            temporary.append(Path(file.name))
            sf.write(file, audio, 24000, format='WAV', subtype='PCM_16')
        with tempfile.NamedTemporaryFile(dir=CACHE, prefix=key + '.', suffix='.json.tmp', delete=False) as file:
            temporary.append(Path(file.name))
            file.write(metadata)
        temporary[0].replace(audio_file)
        temporary[1].replace(metadata_file)
    finally:
        for file in temporary:
            file.unlink(missing_ok=True)
    return result

def warm_up():
    tokens, _ = prepare_tokens('Ready.')
    with torch.inference_mode():
        for result in pipeline.generate_from_tokens(tokens, voice='af_heart', speed=1):
            result.audio.detach().cpu().numpy()

warm_up()
emit({'event':'ready'})
for line in sys.stdin:
    request = {}
    try:
        request = json.loads(line)
        result = render(request.get('text'), request.get('voice', 'af_heart'))
        emit({'id':request['id'], 'result':result})
    except Exception as exc:
        print(f'Narration error: {type(exc).__name__}: {exc}', file=sys.stderr)
        emit({'id':request.get('id'), 'error':str(exc) if isinstance(exc, ValueError) else 'Local voice could not render this passage.'})
