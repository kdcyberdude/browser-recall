// Offscreen document: the microphone for the overlay (a page must never get it). Web Speech gives a live transcript
// where the browser has a speech service; Brave has none, so there (or after a 'network' error) it records a clip
// and the engine has the bridge transcribe it (STT_* env). Talks to agent.js with runtime messages.
'use strict';
const out = m => chrome.runtime.sendMessage({from: 'offscreen', ...m}).catch(() => {});
const SR = self.SpeechRecognition || self.webkitSpeechRecognition;
let webSpeech = !!SR && !navigator.brave, recog = null, media = null, cancelled = false, stopLevel = null;

function listenWebSpeech() {
  recog = new SR();
  recog.lang = navigator.language || 'en-US'; recog.interimResults = true; recog.continuous = false;
  let finalText = '', fallback = false, blocked = false;
  recog.onresult = e => {
    let interim = ''; finalText = '';
    for (const r of e.results) (r.isFinal ? (finalText += r[0].transcript) : (interim += r[0].transcript));
    out({type: 'interim', text: finalText + interim});
  };
  recog.onerror = e => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') blocked = true;
    else if (e.error === 'network' || e.error === 'audio-capture') { webSpeech = false; fallback = true; }
  };
  recog.onend = () => {
    recog = null;
    if (cancelled) return;
    if (fallback) listenRecorded();
    else if (blocked) out({type: 'blocked'});
    else out({type: 'final', text: finalText});
  };
  recog.start();
}

async function listenRecorded() {
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({audio: true}); }
  catch (e) { out({type: e.name === 'NotAllowedError' ? 'blocked' : 'error', text: 'No microphone found. Type instead.'}); return; }
  if (cancelled) { stream.getTracks().forEach(t => t.stop()); return; }
  // Input level for the overlay's mic ring (~12 per second).
  const ac = new AudioContext(), an = ac.createAnalyser(), buf = new Uint8Array(256);
  ac.createMediaStreamSource(stream).connect(an);
  const iv = setInterval(() => {
    an.getByteTimeDomainData(buf);
    let s = 0; for (const v of buf) s += (v - 128) ** 2;
    out({type: 'level', level: Math.min(1, Math.sqrt(s / buf.length) / 40)});
  }, 80);
  stopLevel = () => { clearInterval(iv); ac.close().catch(() => {}); stopLevel = null; };
  const chunks = [];
  media = new MediaRecorder(stream, {mimeType: 'audio/webm'});
  media.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  media.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    if (stopLevel) stopLevel();
    media = null;
    if (cancelled || !chunks.length) return;
    const bytes = new Uint8Array(await new Blob(chunks, {type: 'audio/webm'}).arrayBuffer());
    let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    out({type: 'audio', audio: btoa(bin), mime: 'audio/webm'});
  };
  media.start();
  setTimeout(() => { if (media && media.state === 'recording') media.stop(); }, 20000);
}

chrome.runtime.onMessage.addListener(m => {
  if (!m || m.target !== 'offscreen') return;
  if (m.type === 'start') {
    cancelled = false;
    if (recog || media) return;
    if (webSpeech) listenWebSpeech(); else listenRecorded();
  } else if (m.type === 'stop' || m.type === 'cancel') {
    cancelled = m.type === 'cancel';
    if (recog) recog.stop();
    if (media && media.state === 'recording') media.stop();
  }
});
