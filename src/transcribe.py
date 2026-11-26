"""Transcribe a single DingTalk voice attachment on the relay host."""
import json
import os
import resource
import subprocess
import sys
import tempfile
import wave

import imageio_ffmpeg
from pywhispercpp.model import Model

source, model_path = sys.argv[1:]
resource.setrlimit(resource.RLIMIT_FSIZE, (64 * 1024**2, 64 * 1024**2))
with open(source, "rb") as audio:
    header = audio.read(12)

with tempfile.TemporaryDirectory() as tmp:
    wav = os.path.join(tmp, "voice.wav")
    if header.startswith((b"#!SILK_V3", b"\x02#!SILK_V3")):
        import pilk

        pcm = os.path.join(tmp, "voice.pcm")
        pilk.decode(source, pcm, pcm_rate=16000)
        with open(pcm, "rb") as samples, wave.open(wav, "wb") as output:
            output.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            output.writeframes(samples.read())
    else:
        subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-nostdin", "-v", "error",
                        "-protocol_whitelist", "file,pipe", "-format_whitelist",
                        "amr,ogg,wav,mp3,aac,mov,matroska,webm,aiff,flac,caf,asf",
                        "-i", source, "-ac", "1", "-ar", "16000", wav], check=True, timeout=45)
    model = Model(model_path, n_threads=4, print_progress=False, print_realtime=False)
    segments = model.transcribe(wav, language="zh", translate=False,
                                initial_prompt="这是普通话语音，常用词包括钉钉、Codex、传声筒。")
    print(json.dumps({"text": "".join(s.text for s in segments).strip()}, ensure_ascii=False))
