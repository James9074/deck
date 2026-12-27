#!/bin/sh
# Run as root in a Debian or Ubuntu machine or container of its own, from this folder (docs/voice.md). Can be run again: it brings what is there up to what is here.
# Needs /etc/ears/token.sha256, the hash of the token that the deck sends.
set -eu
cd "$(dirname "$0")"
export DEBIAN_FRONTEND=noninteractive
apt-get -qq update
apt-get -qq -y install python3-venv ca-certificates bzip2 curl openssl >/dev/null
mkdir -p /opt/ears/m /etc/ears
[ -x /opt/ears/v/bin/python ] || python3 -m venv /opt/ears/v
/opt/ears/v/bin/pip -q install --disable-pip-version-check -r requirements.txt

P=sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8
if [ ! -s "/opt/ears/m/$P/encoder.int8.onnx" ]; then
  curl -fsSL -o /opt/ears/p.tar.bz2 "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$P.tar.bz2"
  echo "1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9  /opt/ears/p.tar.bz2" | sha256sum -c -
  tar xjf /opt/ears/p.tar.bz2 -C /opt/ears/m && rm -rf /opt/ears/p.tar.bz2 "/opt/ears/m/$P/test_wavs"
fi
[ -s /opt/ears/m/faster-whisper-small.en/model.bin ] || /opt/ears/v/bin/python -c "
from faster_whisper import download_model
download_model('small.en', output_dir='/opt/ears/m/faster-whisper-small.en')"

[ -s /etc/ears/token.sha256 ] || { echo 'put the hash of the token into /etc/ears/token.sha256'; exit 1; }
chmod 755 /etc/ears && chmod 644 /etc/ears/token.sha256
install -m 644 server.py /opt/ears/server.py
install -m 644 ears.service /etc/systemd/system/ears.service
systemctl daemon-reload
systemctl enable -q ears
systemctl restart ears
sleep 2
curl -fsS http://127.0.0.1:8787/health
