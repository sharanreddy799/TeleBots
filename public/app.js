const $ = (id) => document.getElementById(id);
const VIEWS = ['sign-in', 'start', 'idle', 'ringing', 'talking'];
let call = null;
let audio = null;
let ringer = null;
let recorder = null;

function show(view) {
  for (const name of VIEWS) $(name).hidden = name !== view;
}

async function post(path, body = {}) {
  const res = await fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error((await res.json()).message);
}

function beep() {
  for (const [offset, pitch] of [[0, 660], [0.25, 880], [0.5, 660], [0.75, 880]]) {
    const at = audio.currentTime + offset;
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.frequency.value = pitch;
    volume.gain.setValueAtTime(0, at);
    volume.gain.linearRampToValueAtTime(0.35, at + 0.02);
    volume.gain.linearRampToValueAtTime(0, at + 0.22);
    tone.connect(volume).connect(audio.destination);
    tone.start(at);
    tone.stop(at + 0.24);
  }
  navigator.vibrate?.([400, 200, 400]);
}

function setRinging(on) {
  clearInterval(ringer);
  ringer = null;
  if (on) {
    beep();
    ringer = setInterval(beep, 2000);
  } else {
    navigator.vibrate?.(0);
  }
}

function speak() {
  speechSynthesis.cancel();
  const { bot, message, choices } = call;
  const options = choices.length ? `You can answer: ${choices.join(', or ')}.` : '';
  const speech = new SpeechSynthesisUtterance(`This is ${bot}. ${message}\n${options}`);
  $('no-voice').hidden = true;
  const silent = setTimeout(() => { $('no-voice').hidden = false; }, 3000);
  speech.onstart = () => clearTimeout(silent);
  speechSynthesis.speak(speech);
}

function render(next) {
  const wasTalking = call?.id === next?.id && call?.answered;
  if (call && !next) {
    $('last').textContent = `Last call: ${call.bot}, ${new Date().toLocaleTimeString([], { timeStyle: 'short' })}`;
  }
  call = next;
  const ringing = !!call && !call.answered;
  if (ringing !== !!ringer) {
    setRinging(ringing);
    if (ringing) act('ringing');
  }
  document.title = ringing ? `${call.bot} is calling` : 'TeleBots';
  if (!call) {
    speechSynthesis.cancel();
    if (recorder?.state === 'recording') recorder.stop();
    show('idle');
    return;
  }
  for (const el of document.querySelectorAll('.caller')) el.textContent = call.bot;
  for (const el of document.querySelectorAll('.avatar')) el.textContent = call.bot[0].toUpperCase();
  if (ringing) {
    $('kind').textContent = call.urgent ? 'Urgent call' : 'Incoming call';
    show('ringing');
  } else if (!wasTalking) {
    $('message').textContent = call.message;
    $('choices').replaceChildren(...call.choices.map((choice) => {
      const button = document.createElement('button');
      button.className = 'primary';
      button.textContent = choice;
      button.onclick = () => act('reply', { text: choice });
      return button;
    }));
    $('acknowledge').hidden = call.choices.length > 0;
    $('reply-text').value = '';
    show('talking');
    speak();
  }
}

async function act(action, body) {
  $('error').textContent = '';
  try {
    await post(`/api/owner/calls/${call.id}/${action}`, body);
  } catch (err) {
    $('error').textContent = err.message;
  }
}

/** Records until the button is pressed again, then puts the words in the reply field to check. */
async function record() {
  if (recorder) return recorder.stop();
  $('error').textContent = '';
  speechSynthesis.cancel();
  try {
    const microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
    recorder = new MediaRecorder(microphone);
    const chunks = [];
    recorder.ondataavailable = ({ data }) => chunks.push(data);
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
    recorder.start();
    const limit = setTimeout(() => recorder.stop(), 29_000);
    $('speak').textContent = 'Stop recording';
    await stopped;
    clearTimeout(limit);
    for (const track of microphone.getTracks()) track.stop();
    $('speak').disabled = true;
    $('speak').textContent = 'Writing it down';
    const res = await fetch('/api/owner/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: await toPcm16(await new Blob(chunks).arrayBuffer()),
    });
    const { text, message } = await res.json();
    if (!res.ok) throw new Error(message);
    $('reply-text').value = text;
    if (!text) $('error').textContent = 'No speech was heard. Try again.';
  } catch (err) {
    $('error').textContent = err.name === 'NotAllowedError' ? 'Allow the microphone to speak your reply.' : err.message;
  } finally {
    recorder = null;
    $('speak').disabled = false;
    $('speak').textContent = 'Speak your reply';
  }
}

async function toPcm16(recording) {
  const decoded = await audio.decodeAudioData(recording);
  const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16_000), 16_000);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const samples = (await offline.startRendering()).getChannelData(0);
  return Int16Array.from(samples, (s) => Math.max(-1, Math.min(1, s)) * 32767);
}

async function listen() {
  let version = 0;
  for (;;) {
    try {
      const res = await fetch(`/api/owner/state?version=${version}`);
      if (res.status === 401) {
        render(null);
        show('sign-in');
        return;
      }
      if (!res.ok) throw new Error();
      const state = await res.json();
      $('error').textContent = '';
      version = state.version;
      $('speak').hidden = !state.can_transcribe || !navigator.mediaDevices || !window.MediaRecorder;
      render(state.call);
    } catch {
      $('error').textContent = 'Lost the connection to the server. Trying again.';
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

$('sign-in').onsubmit = async (event) => {
  event.preventDefault();
  $('error').textContent = '';
  try {
    await post('/api/owner/sign-in', { code: $('code').value });
    $('code').value = '';
    show('start');
  } catch (err) {
    $('error').textContent = err.message;
  }
};
$('start-button').onclick = () => {
  audio ??= new AudioContext();
  audio.resume();
  // iPhones only allow speech later if the page has spoken once during a tap.
  speechSynthesis.speak(new SpeechSynthesisUtterance(' '));
  listen();
};
$('answer').onclick = () => act('answer');
$('decline').onclick = () => act('decline');
$('acknowledge').onclick = () => act('acknowledge');
$('hangup').onclick = () => act('hangup');
$('again').onclick = speak;
$('speak').onclick = record;
$('reply').onsubmit = (event) => {
  event.preventDefault();
  act('reply', { text: $('reply-text').value });
};

const signedIn = await fetch('/api/owner/state?version=0');
show(signedIn.status === 401 ? 'sign-in' : 'start');
