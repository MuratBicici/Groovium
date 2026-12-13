// The SDK's side of the conversation. Every call Groovium makes is one of the
// SDK's own, and every event is passed on as it came: what to make of them is
// decided in `SpotifyProvider`, the same as where the SDK runs in the app.
const { say, hear } = window.groovium;

const EVENTS = [
  'ready',
  'not_ready',
  'player_state_changed',
  'initialization_error',
  'authentication_error',
  'account_error',
  'playback_error',
  'autoplay_failed',
];
const CALLS = ['connect', 'pause', 'resume', 'seek', 'setVolume', 'getCurrentState'];

let player = null;
let asks = 0;
/** The SDK's questions for a token, until Groovium answers them. */
const asked = new Map();

function create({ name, volume }) {
  player?.disconnect();
  player = new window.Spotify.Player({
    name,
    volume,
    getOAuthToken: (give) => {
      const ask = ++asks;
      asked.set(ask, give);
      say({ type: 'token', ask });
    },
  });
  for (const event of EVENTS) {
    player.addListener(event, (payload) => say({ type: 'event', name: event, payload: payload ?? null }));
  }
}

hear(async (message) => {
  if (message.call === 'token') {
    asked.get(message.ask)?.(message.token);
    asked.delete(message.ask);
    return;
  }
  if (message.call === 'create') return create(message);
  if (message.call === 'disconnect') {
    player?.disconnect();
    player = null;
    return;
  }
  if (!CALLS.includes(message.call)) return;
  try {
    if (!player) throw new Error('There is no player.');
    const value = await player[message.call](...(message.value === undefined ? [] : [message.value]));
    say({ type: 'reply', id: message.id, value: value ?? null });
  } catch (err) {
    say({ type: 'reply', id: message.id, error: String(err?.message ?? err) });
  }
});

window.onSpotifyWebPlaybackSDKReady = () => say({ type: 'loaded' });

const script = document.createElement('script');
script.src = 'https://sdk.scdn.co/spotify-player.js';
script.onerror = () =>
  say({ type: 'failed', message: 'Could not load the Spotify player. Check your connection.' });
document.head.append(script);
