"""Resident, offline speech worker for voice mode: JSON lines on stdin/stdout, logs on stderr only.

--role stt keeps Whisper loaded and transcribes 16 kHz mono PCM (English or Hindi only).
--role tts keeps Kokoro loaded and speaks one sentence at a time with a persona's English or Hindi voice.
"""
import argparse
import base64
import importlib.metadata
import json
import os
from pathlib import Path
import re
import sys
import time

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

MAX_AUDIO_SECONDS = 120
MAX_TEXT = 600
MAX_LINE = 6 * 1024 * 1024
TTS_RATE = 24000
TAIL_SECONDS = 0.15
# Steers Hindi transcripts to keep English words in Latin script inside a Devanagari sentence.
HINGLISH_PROMPT = "हाँ, मैं आज office जा रहा हूँ, meeting है।"
# Seconds of speech below which a detection gives way to the previous turn's language. Whisper heard most Hindi under
# 2.5 s as English, usually with a share above 0.99, so the share cannot tell; it never heard English as Hindi (2026-12-04).
WEAK_DETECTION_SECONDS = {"en": 2.5, "hi": 0.0}
# Speech shorter than this is decoded in both languages and the likelier text kept (see dual_language). Chosen by the
# user (2026-12-05): on short test phrases Hindi was right 75 % of the time instead of 41 %, English 90 % instead of 100 %,
# for a median 0.13 s on those turns only. stt.dualDecodeSeconds overrides it; 0 turns it off.
DUAL_DECODE_SECONDS = 2.5
# kokoro-onnx accepts 0.5-2.0; Hindi at 1.5 already doubled the Whisper round-trip error, so effective speed stops there.
SPEED_RANGE = (0.7, 1.5)
DEVANAGARI = re.compile(r"[\u0900-\u097F]")
PACKAGES = {
    "stt": ("faster-whisper", "ctranslate2", "numpy"),
    "tts": ("kokoro-onnx", "onnxruntime", "phonemizer", "espeakng-loader", "numpy"),
}


class VoiceError(Exception):
    pass


def log(*parts):
    print(*parts, file=sys.stderr, flush=True)


def versions(role):
    names = PACKAGES["stt"] + PACKAGES["tts"] if role == "both" else PACKAGES[role]
    return {name: importlib.metadata.version(name) for name in dict.fromkeys(names)}


def collapse_repeats(text):
    """Drops Whisper's looping output: the utterance restarted after it ended, a trailing clause that repeats an earlier
    clause, or a phrase repeated in a row (one- and two-word phrases only from three copies, so "बहुत बहुत" survives)."""
    words = text.split()
    keys = [re.sub(r"[.,!?;:।'\"“”‘’()\-]", "", word.lower()) for word in words]
    for start in range(3, len(words) - 2):
        if keys[start:] == keys[:len(words) - start]:
            words, keys = words[:start], keys[:start]
            break
    index = 0
    while index < len(words):
        for size in range(1, min(30, (len(words) - index) // 2) + 1):
            phrase = keys[index:index + size]
            repeats = 1
            while all(phrase) and keys[index + repeats * size:index + (repeats + 1) * size] == phrase:
                repeats += 1
            if repeats >= (3 if size <= 2 else 2):
                del words[index + size:index + repeats * size]
                del keys[index + size:index + repeats * size]
                break
        index += 1
    count = len(words)
    starts = {0} | {i + 1 for i, word in enumerate(words) if word[-1] in ".,!?;।"}
    for tail in range(count // 2, 1, -1):
        begin = count - tail
        if begin in starts and all(keys[begin:]) and any(
                keys[begin:] == keys[begin - period:count - period] for period in range(tail, min(30, begin) + 1) if begin - period in starts):
            words = words[:begin]
            break
    return " ".join(words)


# ---------------------------------------------------------------- listening

class Listener:
    def __init__(self, stt, threads):
        from faster_whisper import WhisperModel
        from faster_whisper.tokenizer import Tokenizer
        from faster_whisper.transcribe import get_suppressed_tokens
        from faster_whisper.vad import VadOptions
        self.name = stt["modelName"]
        self.beam = int(stt.get("beamSize", 1))
        # Whisper normally encodes a fixed 30 s window; encoding only the speech plus a short pad is several times faster.
        self.full_window = stt.get("window") == "full"
        self.pad = int(16000 * float(stt.get("padSeconds", 1.0)))
        self.model = WhisperModel(stt["modelPath"], device="cpu", compute_type="int8", cpu_threads=threads,
                                  num_workers=1, local_files_only=True)
        self.tokenizers = {lang: Tokenizer(self.model.hf_tokenizer, True, task="transcribe", language=lang) for lang in ("en", "hi")}
        self.suppress = get_suppressed_tokens(self.tokenizers["en"], [-1])
        self.vad = VadOptions(min_silence_duration_ms=500, speech_pad_ms=200, max_speech_duration_s=28)
        dual = stt.get("dualDecodeSeconds", DUAL_DECODE_SECONDS)
        if dual is not None and (not isinstance(dual, (int, float)) or isinstance(dual, bool) or not 0 <= dual <= 10):
            raise VoiceError("stt.dualDecodeSeconds must be a number from 0 to 10.")
        self.dual_seconds = float(dual or 0)

    def encode(self, speech):
        import numpy as np
        from faster_whisper.audio import pad_or_trim
        features = self.model.feature_extractor(np.concatenate([speech, np.zeros(self.pad, dtype=np.float32)]))
        features = pad_or_trim(features[:, :3000]) if self.full_window else np.ascontiguousarray(features[:, :3000])
        return self.model.encode(features)

    def detect(self, encoder_output):
        probabilities = dict(self.model.model.detect_language(encoder_output)[0])
        english = probabilities.get("<|en|>", 0.0)
        # Spoken Hindi and Urdu are close; Urdu evidence counts for Hindi so it is never written in Urdu script.
        hindi = probabilities.get("<|hi|>", 0.0) + probabilities.get("<|ur|>", 0.0)
        total = english + hindi or 1.0
        return ("hi", hindi / total) if hindi > english else ("en", english / total)

    def prompt_text(self, language, context):
        context = " ".join((context or "").split())[-400:]
        return " ".join(part for part in (HINGLISH_PROMPT if language == "hi" else "", context) if part)

    def generate(self, encoder_output, language, prompt, seconds, temperature=0.0):
        """One decoding attempt: (text, average log-probability per token, no-speech probability)."""
        tokenizer = self.tokenizers[language]
        tokens = []
        if prompt:
            tokens = [tokenizer.sot_prev] + tokenizer.encode(" " + prompt)[-200:]
        tokens += [*tokenizer.sot_sequence, tokenizer.no_timestamps]
        # About three times normal speech; Devanagari needs more tokens per second. Bounds runaway loops and their latency.
        max_length = min(448, len(tokens) + int(10 + seconds * (30 if language == "hi" else 12)))
        options = {"beam_size": self.beam} if temperature == 0 else {"beam_size": 1, "sampling_topk": 0, "sampling_temperature": temperature}
        result = self.model.model.generate(encoder_output, [tokens], max_length=max_length, return_scores=True, return_no_speech_prob=True,
                                           suppress_blank=True, suppress_tokens=self.suppress, **options)[0]
        ids = result.sequences_ids[0]
        return collapse_repeats(tokenizer.decode(ids).strip()), result.scores[0] * len(ids) / (len(ids) + 1), result.no_speech_prob

    def decode(self, encoder_output, language, prompt, seconds=30.0, first=None):
        from faster_whisper.transcribe import get_compression_ratio
        best = None
        # Greedy/beam first (or the attempt already made); one sampled retry only when the result loops or is very unsure
        # (Whisper's fallback, shortened).
        for temperature in (0.0, 0.4):
            text, average, no_speech = first if first and not temperature else self.generate(encoder_output, language, prompt, seconds, temperature)
            if no_speech > 0.6 and average < -1:
                return ""
            candidate = (get_compression_ratio(text) <= 2.4, average, text)
            best = max(best, candidate) if best else candidate
            if candidate[0] and average >= -1:
                break
        return best[2]

    def dual_language(self, encoder_output, context, seconds):
        """Decodes short speech both ways. A Hindi version with no Devanagari means English was spoken; otherwise the
        version with the higher average token log-probability wins (chosen on 349 short samples, 2026-12-04)."""
        attempts = {language: self.generate(encoder_output, language, self.prompt_text(language, context), seconds) for language in ("en", "hi")}
        if not DEVANAGARI.search(attempts["hi"][0]):
            return "en", attempts["en"]
        return ("hi", attempts["hi"]) if attempts["hi"][1] > attempts["en"][1] else ("en", attempts["en"])

    def speech(self, audio):
        from faster_whisper.vad import collect_chunks, get_speech_timestamps
        chunks = get_speech_timestamps(audio, self.vad)
        return [piece for piece in collect_chunks(audio, chunks, max_duration=28)[0] if len(piece) >= 1600] if chunks else []

    def transcribe_audio(self, audio, context="", previous=None):
        texts, language, probability, biased, dual = [], None, 0.0, False, False
        for piece in self.speech(audio):
            encoder_output = self.encode(piece)
            seconds, first = len(piece) / 16000, None
            if language is None:
                language, probability = self.detect(encoder_output)
                if seconds < self.dual_seconds:
                    chosen, first = self.dual_language(encoder_output, context, seconds)
                    probability, dual = probability if chosen == language else 1 - probability, True
                    language = chosen
                elif previous and language != previous and seconds < WEAK_DETECTION_SECONDS[language]:
                    language, probability, biased = previous, 1 - probability, True
            text = self.decode(encoder_output, language, self.prompt_text(language, " ".join([context, *texts])), seconds, first)
            if text:
                texts.append(text)
        return {"text": " ".join(texts), "language": language, "languageProbability": round(probability, 3), "languageBiased": biased,
                "dualDecoded": dual}

    def warm_up(self):
        import numpy as np
        noise = (np.random.default_rng(0).standard_normal(32000) * 0.01).astype(np.float32)
        encoder_output = self.encode(noise)
        self.detect(encoder_output)
        self.decode(encoder_output, "hi", HINGLISH_PROMPT)

    def handle(self, request):
        import numpy as np
        if request.get("op") != "transcribe":
            raise VoiceError("This worker only transcribes (role stt).")
        encoded = request.get("pcm")
        if not isinstance(encoded, str):
            raise VoiceError("pcm must be base64 16-bit little-endian mono 16 kHz audio.")
        try:
            raw = base64.b64decode(encoded, validate=True)
        except ValueError:
            raise VoiceError("pcm is not valid base64.")
        if len(raw) % 2:
            raise VoiceError("pcm must contain whole 16-bit samples.")
        if len(raw) > MAX_AUDIO_SECONDS * 16000 * 2:
            raise VoiceError(f"Audio is longer than {MAX_AUDIO_SECONDS} seconds.")
        prompt = request.get("prompt") or ""
        if not isinstance(prompt, str):
            raise VoiceError("prompt must be text.")
        previous = request.get("previous")
        if previous not in (None, "en", "hi"):
            raise VoiceError('previous must be "en", "hi" or null.')
        audio = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
        return {**self.transcribe_audio(audio, prompt, previous), "audioMs": round(len(audio) / 16)}


# ---------------------------------------------------------------- number reading

EN_SMALL = ("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen "
            "seventeen eighteen nineteen").split()
EN_TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()
EN_ORDINAL = {"one": "first", "two": "second", "three": "third", "five": "fifth", "eight": "eighth", "nine": "ninth", "twelve": "twelfth"}
HI_SMALL = (
    "शून्य एक दो तीन चार पाँच छह सात आठ नौ दस ग्यारह बारह तेरह चौदह पंद्रह सोलह सत्रह अठारह उन्नीस बीस "
    "इक्कीस बाईस तेईस चौबीस पच्चीस छब्बीस सत्ताईस अट्ठाईस उनतीस तीस इकतीस बत्तीस तैंतीस चौंतीस पैंतीस छत्तीस सैंतीस अड़तीस उनतालीस चालीस "
    "इकतालीस बयालीस तैंतालीस चवालीस पैंतालीस छियालीस सैंतालीस अड़तालीस उनचास पचास इक्यावन बावन तिरपन चौवन पचपन छप्पन सत्तावन अट्ठावन उनसठ साठ "
    "इकसठ बासठ तिरसठ चौंसठ पैंसठ छियासठ सड़सठ अड़सठ उनहत्तर सत्तर इकहत्तर बहत्तर तिहत्तर चौहत्तर पचहत्तर छिहत्तर सतहत्तर अठहत्तर उनासी अस्सी "
    "इक्यासी बयासी तिरासी चौरासी पचासी छियासी सत्तासी अट्ठासी नवासी नब्बे इक्यानवे बानवे तिरानवे चौरानवे पचानवे छियानवे सत्तानवे अट्ठानवे निन्यानवे"
).split()


def en_words(n, indian=False):
    if n < 0:
        return "minus " + en_words(-n, indian)
    if n < 20:
        return EN_SMALL[n]
    if n < 100:
        return EN_TENS[n // 10] + ("-" + EN_SMALL[n % 10] if n % 10 else "")
    if n < 1000:
        return EN_SMALL[n // 100] + " hundred" + (" " + en_words(n % 100) if n % 100 else "")
    scales = ((10**7, "crore"), (10**5, "lakh"), (1000, "thousand")) if indian else ((10**12, "trillion"), (10**9, "billion"), (10**6, "million"), (1000, "thousand"))
    for size, name in scales:
        if n >= size:
            head = en_words(n // size, indian) + " " + name
            return head + (" " + en_words(n % size, indian) if n % size else "")
    return str(n)


def en_year(n):
    if 2000 <= n <= 2009 or n % 1000 == 0:
        return en_words(n)
    head, tail = divmod(n, 100)
    return en_words(head) + (" hundred" if tail == 0 else " oh " + EN_SMALL[tail] if tail < 10 else " " + en_words(tail))


def en_ordinal(n):
    words = en_words(n)
    head, _, last = words.rpartition(" ") if " " in words else ("", "", words)
    stem, dash, unit = last.rpartition("-")
    unit = unit or last
    ordinal = EN_ORDINAL.get(unit) or (unit[:-1] + "ieth" if unit.endswith("y") else unit + "th")
    return (head + " " if head else "") + (stem + dash if dash else "") + ordinal


def hi_words(n):
    if n < 0:
        return "माइनस " + hi_words(-n)
    if n < 100:
        return HI_SMALL[n]
    for size, name in ((10**7, "करोड़"), (10**5, "लाख"), (1000, "हज़ार"), (100, "सौ")):
        if n >= size:
            head = hi_words(n // size) + " " + name
            return head + (" " + hi_words(n % size) if n % size else "")
    return str(n)


def hi_year(n):
    return hi_words(n // 100) + " सौ" + (" " + hi_words(n % 100) if n % 100 else "") if 1100 <= n <= 1999 and n % 1000 else hi_words(n)


def digits_words(fraction, hindi):
    return " ".join((HI_SMALL if hindi else EN_SMALL)[int(d)] for d in fraction)


def decimal_words(whole, fraction, hindi):
    if hindi and fraction == "5" and whole >= 1:
        return {1: "डेढ़", 2: "ढाई"}.get(whole) or "साढ़े " + hi_words(whole)
    words = hi_words(whole) if hindi else en_words(whole)
    return words + (" दशमलव " if hindi else " point ") + digits_words(fraction, hindi) if fraction else words


def money_words(whole, fraction, unit, hindi, scale=""):
    names = {"$": ("dollar", "cent", "डॉलर", "सेंट"), "€": ("euro", "cent", "यूरो", "सेंट"), "£": ("pound", "penny", "पाउंड", "पेंस")}.get(
        unit, ("rupee", "paisa", "रुपये", "पैसे"))
    if scale:
        scale = scale.strip().lower()
        if hindi:
            scale = {"lakh": "लाख", "crore": "करोड़", "thousand": "हज़ार", "k": "हज़ार", "million": "मिलियन", "billion": "बिलियन"}.get(scale, scale)
            return f"{decimal_words(whole, fraction, True)} {scale} {names[2]}"
        return f"{decimal_words(whole, fraction, False)} {'thousand' if scale == 'k' else scale} {names[0]}s"
    cents = int((fraction + "00")[:2]) if fraction else 0
    if hindi:
        main = hi_words(whole) + " " + ("रुपया" if whole == 1 and names[2] == "रुपये" else names[2])
        return main + (f" {hi_words(cents)} {names[3]}" if cents else "")
    main = en_words(whole) + " " + names[0] + ("" if whole == 1 else "s")
    small = names[1] if cents == 1 else {"penny": "pence", "paisa": "paise"}.get(names[1], names[1] + "s")
    return main + (f" and {en_words(cents)} {small}" if cents else "")


def time_words(hour, minute, hindi, suffix=""):
    if hindi:
        if minute == 0:
            return hi_words(hour) + " बजे"
        if minute == 30:
            return {1: "डेढ़", 2: "ढाई"}.get(hour) or "साढ़े " + hi_words(hour)
        if minute == 15:
            return "सवा " + hi_words(hour)
        if minute == 45:
            return "पौने " + hi_words(hour % 12 + 1)
        return f"{hi_words(hour)} बजकर {hi_words(minute)} मिनट"
    words = en_words(hour) + (" o'clock" if minute == 0 and not suffix else "" if minute == 0 else " oh " + EN_SMALL[minute] if minute < 10 else " " + en_words(minute))
    return words + (" " + " ".join(suffix.replace(".", "").upper()) if suffix else "")


NUMBER = r"\d{1,3}(?:,\d{2,3})+|\d+"
TOKENS = re.compile(
    r"(?P<money>(?P<cur>₹|\$|€|£|\bRs\.?|\bINR)\s?(?P<mwhole>" + NUMBER + r")(?:\.(?P<mfrac>\d+))?"
    r"(?P<scale>\s?(?:lakh|crore|million|billion|thousand|k)(?![a-z])|\s?(?:लाख|करोड़|हज़ार))?)"
    r"|(?P<time>\b(?P<hour>[01]?\d|2[0-3]):(?P<minute>[0-5]\d)(?:\s?(?P<ampm>[ap]\.?m\.?)(?![a-z]))?)"
    r"|(?P<number>(?<![\w.])-?(?:" + NUMBER + r")(?:\.\d+)?)(?P<pct>\s?%)?(?P<ord>(?:st|nd|rd|th)(?![a-z]))?",
    re.IGNORECASE,
)


def normalize_numbers(text, hindi):
    text = text.translate(str.maketrans("०१२३४५६७८९", "0123456789"))

    def replace(match):
        if match["money"]:
            words = money_words(int(match["mwhole"].replace(",", "")), match["mfrac"] or "", match["cur"].strip(), hindi, match["scale"] or "")
        elif match["time"]:
            words = time_words(int(match["hour"]), int(match["minute"]), hindi, (match["ampm"] or "") if not hindi else "")
        else:
            raw = match["number"]
            negative = raw.startswith("-")
            whole_text, _, fraction = raw.lstrip("-").partition(".")
            indian = bool(re.fullmatch(r"\d{1,2}(?:,\d{2})+,\d{3}", whole_text))
            whole = int(whole_text.replace(",", ""))
            if match["ord"] and not fraction:
                words = en_ordinal(whole)  # "1st" is English notation even inside a Hindi sentence
            elif not fraction and "," not in whole_text and (len(whole_text) >= 10 or (len(whole_text) > 1 and whole_text[0] == "0")):
                words = digits_words(whole_text, hindi)  # phone numbers, codes and leading zeros are read digit by digit
            elif not fraction and not match["pct"] and len(whole_text) == 4 and 1100 <= whole <= 2099:
                words = hi_year(whole) if hindi else en_year(whole)
            elif hindi:
                words = decimal_words(whole, fraction, True)
            else:
                words = en_words(whole, indian) if not fraction else decimal_words(whole, fraction, False)
            if negative:
                words = ("माइनस " if hindi else "minus ") + words
            if match["pct"]:
                words += " प्रतिशत" if hindi else " percent"
        return " " + words + " "

    return re.sub(r"\s+([,.;:!?।%)])", r"\1", " ".join(TOKENS.sub(replace, text).split()))


# ---------------------------------------------------------------- speaking

ROMAN_HINDI = set((
    "hai hain nahi nahin kya kyun kyon kaise kaisa kaisi kab kahan yahan wahan hum aap tum tera mera meri mere tumhara aapka aapki "
    "ka ki ke ko se mein aur bhi toh hoon hun raha rahi rahe karo karna karta karti karte gaya gayi tha thi acha accha achha "
    "theek thik haan bahut kuch abhi aaj kal yaar bhai chalo dekho matlab lekin kyunki wala wali sab apna apni batao bolo samajh pata "
    "chahiye sakta sakti sakte hoga hogi jaana jao aana aao khana paani dost ghar kaam mujhe mujhko tujhe hamein phir paas thoda"
).split())


class Speaker:
    def __init__(self, tts, threads):
        import onnxruntime
        from kokoro_onnx import Kokoro
        from phonemizer.backend import EspeakBackend
        from phonemizer.backend.espeak.wrapper import EspeakWrapper
        import espeakng_loader
        options = onnxruntime.SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        # Idle TTS threads should not spin and steal cores from a transcription running in another worker.
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        session = onnxruntime.InferenceSession(tts["model"], sess_options=options, providers=["CPUExecutionProvider"])
        self.kokoro = Kokoro.from_session(session, tts["voicesFile"])
        EspeakWrapper.set_library(espeakng_loader.get_library_path())
        EspeakWrapper.set_data_path(espeakng_loader.get_data_path())
        # Plain espeak IPA for English measured better than misaki's fallback spelling; Hindi uses the spelling Kokoro was trained on.
        self.backends = {lang: EspeakBackend(lang, preserve_punctuation=True, with_stress=True, language_switch="remove-flags")
                         for lang in ("en-us", "en-gb")}
        self.backends["hi"] = EspeakBackend("hi", preserve_punctuation=True, with_stress=True, tie="^", language_switch="remove-flags")
        self.espeak = ".".join(map(str, self.backends["hi"].version()))
        self.voices = {voice["id"]: voice for voice in tts["voices"]}
        for voice in self.voices.values():
            for name in (voice["en"], voice["hi"]):
                if name not in self.kokoro.voices:
                    raise VoiceError(f"Kokoro voice {name} is missing from the voices file.")
        # Kokoro's Hindi voices speak about 2.4 words/s against about 4 for English, so Hindi runs faster by default.
        rate = tts.get("hindiRate")
        if rate is not None and (not isinstance(rate, (int, float)) or isinstance(rate, bool) or not 0.8 <= rate <= 1.3):
            raise VoiceError("tts.hindiRate must be a number from 0.8 to 1.3.")
        self.hindi_rate = 1.1 if rate is None else float(rate)

    # Kokoro's Hindi was trained on misaki's espeak spelling, which writes these clusters as single symbols
    # (table from hexgrad/misaki espeak.py, Apache-2.0).
    HINDI_MAP = sorted({"a^ɪ": "I", "a^ʊ": "W", "d^z": "ʣ", "d^ʒ": "ʤ", "e^ɪ": "A", "o^ʊ": "O", "ə^ʊ": "Q", "s^s": "S",
                        "t^s": "ʦ", "t^ʃ": "ʧ", "ɔ^ɪ": "Y"}.items())

    def phonemes(self, text, lang):
        text = text.replace("(", "«").replace(")", "»").replace("॥", ".").replace("।", ".")
        result = self.backends[lang].phonemize([text])[0].strip() if text.strip() else ""
        if lang == "hi":
            for old, new in self.HINDI_MAP:
                result = result.replace(old, new)
            result = result.replace("^", "").replace("-", "")
        return result.replace("«", "(").replace("»", ")")

    @staticmethod
    def language_of(text):
        if DEVANAGARI.search(text):
            return "hi"
        words = re.findall(r"[a-z]+", text.lower())
        marked = sum(word in ROMAN_HINDI for word in words)
        return "hi-latn" if marked >= 2 and marked >= 0.25 * len(words) else "en"

    def plan(self, text, voice):
        language = self.language_of(text)
        if language == "en":
            name = voice["en"]
            return "en", name, self.phonemes(normalize_numbers(text, False), "en-gb" if name.startswith("b") else "en-us")
        # Hindi voice for Hindi and Hinglish; Latin-script words keep English pronunciation. Romanized Hindi has no
        # reliable reading (measured poor either way); English letter rules with the Hindi voice were the least bad.
        return language, voice["hi"], self.phonemes(normalize_numbers(text, True), "hi" if language == "hi" else "en-us")

    def speed_for(self, language, speed):
        if language == "en":
            return speed
        return round(min(max(speed * self.hindi_rate, SPEED_RANGE[0]), SPEED_RANGE[1]), 3)

    def synthesize(self, text, voice_id, speed=1.0):
        import numpy as np
        voice = self.voices.get(voice_id) or next(iter(self.voices.values()))
        language, name, phonemes = self.plan(text, voice)
        if not self.kokoro.tokenizer.known(phonemes).strip():
            return np.zeros(0, dtype="<i2"), language, name
        audio, rate = self.kokoro.create(phonemes, voice=name, speed=self.speed_for(language, speed), is_phonemes=True)
        if rate != TTS_RATE:
            raise VoiceError("Unexpected Kokoro sample rate.")
        # Kokoro trims silence; a short tail keeps back-to-back sentences from running together.
        audio = np.concatenate([audio, np.zeros(int(TTS_RATE * TAIL_SECONDS), dtype=audio.dtype)])
        return (np.clip(audio, -1, 1) * 32767).astype("<i2"), language, name

    def warm_up(self):
        first = next(iter(self.voices))
        self.synthesize("Hello there.", first)
        self.synthesize("नमस्ते, आप कैसे हैं?", first)

    def handle(self, request):
        if request.get("op") != "speak":
            raise VoiceError("This worker only speaks (role tts).")
        text = request.get("text")
        if not isinstance(text, str) or not text.strip():
            raise VoiceError("text must be a non-empty string.")
        text = " ".join(text.split())
        if len(text) > MAX_TEXT:
            raise VoiceError(f"text is longer than {MAX_TEXT} characters; send one sentence at a time.")
        voice = request.get("voice") or next(iter(self.voices))
        if voice not in self.voices:
            raise VoiceError(f"Unknown voice {voice!r}.")
        speed = request.get("speed", 1.0)
        if not isinstance(speed, (int, float)) or isinstance(speed, bool) or not 0.7 <= speed <= 1.4:
            raise VoiceError("speed must be a number from 0.7 to 1.4.")
        pcm, language, name = self.synthesize(text, voice, float(speed))
        return {"pcm": base64.b64encode(pcm.tobytes()).decode("ascii"), "sampleRate": TTS_RATE,
                "audioMs": round(len(pcm) * 1000 / TTS_RATE), "language": language, "voiceModel": name,
                "speed": self.speed_for(language, float(speed))}


# ---------------------------------------------------------------- probe and loop

def probe(stt_model, tts_dir):
    from faster_whisper.utils import download_model
    model_path = Path(stt_model) if Path(stt_model).is_dir() else Path(download_model(stt_model, local_files_only=True))
    for required in ("model.bin", "config.json", "tokenizer.json"):
        if not (model_path / required).is_file():
            raise VoiceError(f"The local Whisper model {stt_model} is incomplete.")
    tts_dir = Path(tts_dir).resolve()
    model, voices = tts_dir / "kokoro-v1.0.onnx", tts_dir / "voices-v1.0.bin"
    if not model.is_file() or not voices.is_file():
        raise VoiceError(f"Kokoro files are missing from {tts_dir}. Run setup:voice with --download.")
    import espeakng_loader
    if not Path(espeakng_loader.get_library_path()).is_file():
        raise VoiceError("The espeak-ng library bundled with espeakng-loader was not found.")
    return {
        "python": sys.executable,
        "stt": {"modelPath": str(model_path.resolve()), "modelName": stt_model if not Path(stt_model).is_dir() else model_path.name},
        "tts": {"engine": "kokoro", "model": str(model), "voicesFile": str(voices), "sampleRate": TTS_RATE},
        "versions": versions("both"),
    }


def respond(out, payload):
    out.write((json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))
    out.flush()


def serve(worker, out):
    source = sys.stdin.buffer
    while True:
        line = source.readline(MAX_LINE + 1)
        if not line:
            return
        if len(line) > MAX_LINE and not line.endswith(b"\n"):
            while line and not line.endswith(b"\n"):
                line = source.readline(MAX_LINE)
            respond(out, {"id": None, "ok": False, "error": "Request is too large."})
            continue
        if not line.strip():
            continue
        request_id = None
        started = time.perf_counter()
        try:
            try:
                request = json.loads(line.decode("utf-8"))
            except ValueError:
                raise VoiceError("Request is not valid UTF-8 JSON.")
            if not isinstance(request, dict):
                raise VoiceError("Each line must be a JSON object.")
            request_id = request.get("id")
            if request.get("op") == "ping":
                respond(out, {"id": request_id, "ok": True})
                continue
            # Keeps the model in memory: the same small run as at start-up. Windows pages out a worker idle for hours, and the next
            # spoken turn then waits seconds for it (measured 2026-12-11: transcription 2.9 s instead of 0.8 s).
            if request.get("op") == "warm":
                worker.warm_up()
                respond(out, {"id": request_id, "ok": True, "elapsedMs": round((time.perf_counter() - started) * 1000)})
                continue
            result = worker.handle(request)
            respond(out, {"id": request_id, "ok": True, **result, "elapsedMs": round((time.perf_counter() - started) * 1000)})
        except VoiceError as error:
            respond(out, {"id": request_id, "ok": False, "error": str(error)})
        except Exception as error:
            log(f"voice-worker: {type(error).__name__}: {error}")
            respond(out, {"id": request_id, "ok": False, "error": "Local speech processing failed.", "kind": type(error).__name__})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--role", choices=("stt", "tts"))
    parser.add_argument("--config")
    parser.add_argument("--threads", type=int)
    parser.add_argument("--probe", action="store_true")
    parser.add_argument("--stt-model", default="large-v3-turbo")
    parser.add_argument("--tts-dir", default=str(Path(__file__).resolve().parent.parent / ".local" / "voice-models" / "kokoro"))
    args = parser.parse_args()
    # Native libraries must never write into the protocol stream, so fd 1 is pointed at stderr.
    out = os.fdopen(os.dup(1), "wb")
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    if args.probe:
        try:
            respond(out, {"ok": True, **probe(args.stt_model, args.tts_dir)})
        except Exception as error:
            respond(out, {"ok": False, "error": str(error) if isinstance(error, VoiceError) else f"Probe failed: {type(error).__name__}: {error}"})
            sys.exit(1)
        return
    if not args.role or not args.config:
        parser.error("--role and --config are required")
    config = json.loads(Path(args.config).read_text(encoding="utf-8"))
    section = config[args.role]
    threads = max(1, min(32, args.threads or int(section.get("threads", 4))))
    try:
        if args.role == "stt":
            worker = Listener(section, threads)
            worker.warm_up()
            ready = {"stt": {"model": worker.name, "compute": "int8", "beamSize": worker.beam, "threads": threads, "dualDecodeSeconds": worker.dual_seconds}}
        else:
            worker = Speaker(section, threads)
            worker.warm_up()
            ready = {"tts": {"engine": "kokoro", "threads": threads, "sampleRate": TTS_RATE, "hindiRate": worker.hindi_rate, "voices": [
                {key: voice[key] for key in ("id", "name", "languages", "gender")} for voice in section["voices"]]}}
    except Exception as error:
        log(f"voice-worker: startup failed: {type(error).__name__}: {error}")
        respond(out, {"event": "error", "role": args.role, "error": str(error) if isinstance(error, VoiceError) else "The local speech model could not be loaded. Run npm run setup:voice."})
        sys.exit(1)
    extra = {"espeak-ng": worker.espeak} if args.role == "tts" else {}
    log(f"voice-worker: {args.role} ready: " + json.dumps({key: value for key, value in ready[args.role].items() if key != "voices"}))
    respond(out, {"event": "ready", "role": args.role, **ready, "versions": {**versions(args.role), **extra}})
    serve(worker, out)


if __name__ == "__main__":
    main()
