import { useCallback, useEffect, useRef, useState } from 'react';
import {
  account as fetchAccount,
  beginAuth,
  hasClientId,
  isAuthenticated,
  missingScopes,
  onAccountChange,
  type SpotifyAccount,
} from '@/core/security/spotifyAuth';
import { usePlayerStore } from '@/core/store';
import { describeAuthError } from '@/core/security/authErrors';
import { SetupSteps } from './SetupSteps';
import { SearchSheet, opensSearch } from './SearchLayer';
import { SearchButton } from './SearchParts';
import { SpotifySearch } from './SpotifySearch';
import { SpotifyCrates } from './SpotifyCrates';
import { SpotlightStrip } from './SpotlightStrip';
import { GenreShelves, OpenedShelf, RecentShelf, SavedShelf, TopAlbumsShelf } from './SpotifyHome';
import { ArrangedShelves } from './ArrangedShelves';
import { RadioShelf } from '@/components/radio/RadioShelf';
import { readHidden, readOrder, writeHidden, writeOrder } from './arrange';
import { LIKE_SCOPE, LIKED_SCOPE } from '@/core/providers/spotifyApi';
import { OpenCrate } from './OpenCrate';
import { RemoveSheet, SheetPresence } from './CrateSheets';
import { useSpotifyPlaylistsStore } from '@/core/spotify/store';
import { useArtistPage } from '@/core/spotify/artist';
import type { SpotifyPlaylist } from '@/core/providers/spotifyPlaylists';
import { useT } from '@/core/i18n';
import { DRAWER_WIDTH } from '@/platform/window';
import { useOnline } from '@/platform/online';

type Stage = 'loading' | 'setup' | 'disconnected' | 'connecting' | 'connected';

interface SpotifyDrawerProps {
  onClose: () => void;
  id: string;
  /** The library's Groovium | Spotify choice, drawn where the heading was. */
  switcher?: React.ReactNode;
  /** Whether this side is the one showing. Typing opens its search only then. */
  active?: boolean;
}

/**
 * Spotify, pulled out beside the player rather than laid over it.
 *
 * This was a panel that covered the platter. It is a drawer now: the window
 * gets wider and this stands next to the deck, so a record can be dragged from
 * here onto it and both are visible while that happens. Nothing here is modal —
 * the player keeps playing, and every control on it stays live.
 *
 * There is no `open` prop and no `inert`. A drawer that is not open is not
 * rendered at all, because unlike the stage panels it has nowhere to hide: it
 * occupies width the window would otherwise not have.
 *
 * Four states, because the setup has genuinely distinct stages and collapsing
 * them would leave the user guessing which part failed.
 */
export function SpotifyDrawer({ onClose, id, switcher, active = true }: SpotifyDrawerProps) {
  const t = useT();
  /**
   * The search, which is a layer over this rather than a box inside it.
   *
   * Null for shut. A string for open, holding the letter that opened it — which
   * is empty when the button was pressed and one character when somebody simply
   * started typing.
   */
  const [searching, setSearching] = useState<string | null>(null);
  /** The magnifier, which the search grows out of and goes back into. */
  const magnifier = useRef<HTMLButtonElement | null>(null);
  const closeSearch = useCallback(() => setSearching(null), []);
  // An artist's page opened over the search — from a song's menu in it — takes
  // its place, rather than two windows sitting one on the other.
  useEffect(
    () =>
      useArtistPage.subscribe((now, before) => {
        if (now.shown && now.shown !== before.shown) setSearching(null);
      }),
    [],
  );
  const signOutOfSpotify = usePlayerStore((s) => s.signOutOfSpotify);
  const forgetSpotify = usePlayerStore((s) => s.forgetSpotify);
  const [stage, setStage] = useState<Stage>('loading');
  const [account, setAccount] = useState<SpotifyAccount | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * Permissions this build needs that the stored token does not carry.
   *
   * Kept apart from `stage` deliberately. Being short a scope is not a state
   * the drawer is *in* — search and playback are what the old grant already
   * covers, and `/search` asks for no scope at all. Only the parts that need
   * more say so, where they would otherwise be.
   */
  const [missing, setMissing] = useState<string[]>([]);
  /**
   * The ones whose absence empties the page. Liked songs are not among them:
   * that shelf asks in its own place, so a grant from before it arrived costs
   * one shelf and not the drawer.
   */
  // The library's two are asked for where they are used, not by closing the drawer until they are given.
  const blocking = missing.filter((scope) => scope !== LIKED_SCOPE && scope !== LIKE_SCOPE);
  /** Whether the shelves are loose and being put in order — see `ArrangedShelves`. */
  const [arranging, setArranging] = useState(false);
  const [order, setOrder] = useState(() => readOrder(HOME_SHELVES));
  const [hidden, setHidden] = useState(readHidden);
  const hide = useCallback((next: string[]) => {
    setHidden(next);
    writeHidden(next);
  }, []);
  const reorder = useCallback((next: string[]) => {
    setOrder(next);
    writeOrder(next);
  }, []);

  const openId = useSpotifyPlaylistsStore((s) => s.openId);
  const openOrigin = useSpotifyPlaylistsStore((s) => s.openOrigin);
  const playlists = useSpotifyPlaylistsStore((s) => s.playlists);
  const closeCrate = useSpotifyPlaylistsStore((s) => s.closeCrate);
  const openFace = useSpotifyPlaylistsStore((s) => s.openFace);
  // A playlist from the shelf, or an album, the liked songs or a playlist not
  // on the shelf yet, from the front page: drawn as a playlist that nothing
  // here can change.
  const onShelf = playlists.find((p) => p.id === openId) ?? null;
  const opened: SpotifyPlaylist | null =
    onShelf ??
    (openId && openFace
      ? {
          id: openId,
          name: openFace.name,
          description: '',
          isPublic: false,
          snapshotId: '',
          trackCount: openFace.trackCount,
          ownerId: '',
          ownerName: openFace.artist ?? '',
          ...(openFace.cover ? { coverArtUrl: openFace.cover } : {}),
        }
      : null);

  /**
   * Whether there is a network to reach Spotify over.
   *
   * Without one, nothing on this side can do anything: the songs are streamed,
   * the shelves are Spotify's answers, and so is the search. So the side says
   * that and only that, rather than a shelf of records that each fail when
   * pressed. The local side is not touched — what is on this computer plays
   * the same with or without a network.
   */
  const online = useOnline();

  /** Which stage the drawer should show, asked without touching state. */
  const stageFor = useCallback(async (): Promise<Stage> => {
    if (!(await hasClientId())) return 'setup';
    return (await isAuthenticated()) ? 'connected' : 'disconnected';
  }, []);

  const refresh = useCallback(async () => {
    setStage(await stageFor());
  }, [stageFor]);

  useEffect(() => {
    // Deferred rather than called straight from the effect body: `refresh`
    // reaches Tauri and then sets state, and doing that synchronously inside an
    // effect cascades a second render before the first has painted.
    let cancelled = false;
    void (async () => {
      const next = await stageFor();
      if (cancelled) return;
      setStage(next);
      if (next !== 'connected') return;

      // Whose account it is, for a session that did not do the signing in.
      // The name used to arrive only as the return value of `beginAuth`, so it
      // showed until the window closed and was gone on the next launch — even
      // though the tokens that identify the account had outlived it.
      //
      // A failure here is not a failure to be signed in: the token is on disk
      // either way, and being offline should cost the name and nothing else.
      try {
        const who = await fetchAccount();
        if (!cancelled && who) setAccount(who);
      } catch {
        /* the drawer works without a name */
      }

      const short = await missingScopes();
      if (!cancelled) setMissing(short);
    })();
    return () => {
      cancelled = true;
    };
  }, [stageFor]);

  async function connect() {
    setStage('connecting');
    setError(null);
    try {
      setAccount(await beginAuth());
      // Re-read rather than assume. Asking for a scope is not being given it —
      // somebody can approve a narrower set than was requested — so the notice
      // goes away because Spotify said the grant is complete, not because a
      // button was pressed. Without this it would sit there until the drawer
      // was closed and opened again, over a grant that had already arrived.
      setMissing(await missingScopes());
      setStage('connected');
    } catch (err) {
      setError(describeAuthError(err));
      setStage('disconnected');
    }
  }

  /**
   * Asked first. "Sign out" sits beside the search and the close button, and
   * one press of it used to end the session there and then — the song
   * stopped, the shelves emptied, and getting back meant signing in again.
   */
  const [askingSignOut, setAskingSignOut] = useState(false);

  // Escape puts the question away, before anything under it hears the key.
  useEffect(() => {
    if (!askingSignOut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      setAskingSignOut(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [askingSignOut]);

  async function disconnect() {
    setAskingSignOut(false);
    // Through the store rather than straight to `signOut`, so clearing the
    // tokens and stopping what they were playing cannot drift apart.
    await signOutOfSpotify();
    setAccount(null);
    setStage('disconnected');
  }

  async function changeClientId() {
    // Signing out first. The tokens belonged to the old registration, and
    // clearing only the ID left them behind — see `forgetSpotify`.
    await forgetSpotify();
    setAccount(null);
    setStage('setup');
  }

  /**
   * Hearing that the account has gone, from wherever it went.
   *
   * The stage is this component's own state, so it only ever changed when this
   * component changed it. Forgetting Spotify from Settings emptied the shelf
   * underneath — the store listens — and left the drawer saying it was
   * connected, with the two spotlight rows still showing what they had fetched,
   * until it was closed and opened again.
   *
   * So the stage is asked for again, rather than assumed: signing out leaves a
   * Client ID and is `disconnected`, forgetting Spotify leaves none and is
   * `setup`. Only the latest answer is taken — Settings does both in a row, and
   * the two questions can come back in either order.
   *
   * Signing in is not handled here. The only place that happens is `connect`,
   * which sets everything it needs itself.
   */
  useEffect(() => {
    let asked = 0;
    return onAccountChange((who) => {
      if (who !== null) return;
      const mine = ++asked;
      setAccount(null);
      setMissing([]);
      setSearching(null);
      void stageFor().then((next) => {
        if (mine === asked) setStage(next);
      });
    });
  }, [stageFor]);

  // Back on a network, the name that could not be fetched without one. The
  // shelves need nothing of the sort: they were not mounted while offline, and
  // ask Spotify again as they come back.
  useEffect(() => {
    if (!online || stage !== 'connected' || account) return;
    let cancelled = false;
    void (async () => {
      try {
        const who = await fetchAccount();
        if (!cancelled && who) setAccount(who);
      } catch {
        /* the drawer works without a name */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [online, stage, account]);

  /**
   * Opening the search from the keyboard.
   *
   * Hiding something behind a press is only free if pressing is not the only
   * way to reach it. Ctrl+F is the one everybody already knows, and a plain
   * letter is the one nobody has to be told: type at the drawer and the search
   * opens with what you typed already in it.
   *
   * Bound while the drawer is open and connected, and never while something is
   * already being typed into — see `opensSearch`, which is where the rule about
   * what counts as typing lives.
   */
  useEffect(() => {
    // Nor over an open crate: a letter typed there is not the start of a search
    // of the shelf it is covering.
    if (!active || !online || stage !== 'connected' || searching !== null || openId !== null || arranging) {
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      const onto =
        tag === 'INPUT' || tag === 'TEXTAREA' || el?.isContentEditable ? 'field' : 'elsewhere';

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearching('');
        return;
      }
      if (!opensSearch(e.key, { ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey }, onto)) return;
      // Taken rather than let through, or the letter lands somewhere else as
      // well as in the box it is about to open.
      e.preventDefault();
      setSearching(e.key);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, online, stage, searching, openId, arranging]);

  /**
   * Escape puts the shelves back rather than closing the drawer: arranging is
   * the thing being done, and it is what somebody pressing Escape means to
   * stop. Caught before the drawer's own handler, as the search's is.
   */
  useEffect(() => {
    if (!arranging) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setArranging(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [arranging]);

  return (
    <aside
      id={id}
      // A hairline is the whole separation. The shell's own gradient runs
      // straight through both halves, which is what makes this read as the
      // window having been pulled open rather than as a second window parked
      // against the first.
      // `relative` so an opened crate covers this and stops here. Without it
      // the nearest positioned ancestor is the shell, and the layer would take
      // the deck with it.
      //
      // `isolate` so it stops there in the stacking order too. An opened crate
      // is a layer over the drawer and nothing else, but its z-index was being
      // read against the whole window — it landed among the modal sheets, above
      // the layer records fly and are carried in, and a record lifted out of a
      // sleeve went behind the page it came from. Isolating the drawer makes
      // the crate's number mean "over the drawer", which is all it ever meant.
      className="relative isolate flex h-full shrink-0 flex-col border-l border-[var(--color-edge)]"
      // The fade colour an opened crate's list uses. It is the only thing in
      // here that still fades: a crate lays its own opaque surface over the
      // drawer, so painting that surface's colour at the foot of its list is
      // invisible the way it is meant to be. The drawer's own lists have no
      // surface — the visualiser is behind them — so they do not fade at all.
      // Two thirds of the way down the window is where a docked panel ends;
      // this one ends at the bottom, so it is the colour the shell has
      // actually reached by then.
      style={{ width: `${DRAWER_WIDTH}px`, ['--fade-colour' as string]: 'var(--color-shell-900)' }}
    >
      {/* Marked, so changing sides moves what is under it and not this. */}
      <div data-drawer-head className="flex shrink-0 items-center justify-between px-3 py-2">
        {/* A brand and, once connected, someone's name. Neither is a Turkish
            word, and uppercasing under Turkish rules turned "Spotify" into
            "SPOTİFY". */}
        {switcher ? (
          <span className="flex min-w-0 items-center gap-2">{switcher}</span>
        ) : (
          <span
            lang="en"
            className="min-w-0 truncate text-label font-medium tracking-[0.18em] text-brass-400/80 uppercase"
          >
            {stage === 'connected' && account
              ? t('spotify.heading', { name: account.displayName })
              : t('panel.spotify')}
          </span>
        )}
        {/* What to do while arranging, beside the way out of it. Up here
            rather than over the shelves: there, appearing pushed the whole
            page down at the moment somebody reached for it. Always laid out
            and only faded, so nothing in this row moves either. */}
        <span
          aria-hidden={!arranging}
          className={`min-w-0 flex-1 truncate px-2 text-right text-meta text-cream-400 transition-opacity duration-200 ${
            arranging ? 'opacity-100' : 'pointer-events-none opacity-0'
          }`}
        >
          {t('home.arrangeHint')}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          {online && stage === 'connected' && blocking.length === 0 && (
            <ArrangeButton arranging={arranging} onPress={() => setArranging((on) => !on)} />
          )}
          {online && stage === 'connected' && (
            <SearchButton
              ref={magnifier}
              label={t('spotify.searchHeading')}
              lifted={searching !== null}
              onPress={() => {
                setArranging(false);
                setSearching('');
              }}
            />
          )}
          {/* Whose Spotify it is, and the way out of it, in one place. The name
              was loose beside the switch and signing out was a word in capitals
              among the icons; neither is something looked for often. */}
          {online && stage === 'connected' && account && (
            <AccountMenu name={account.displayName} onSignOut={() => setAskingSignOut(true)} />
          )}
          <button
            type="button"
            aria-label={t('spotify.close')}
            title={t('common.close')}
            onClick={onClose}
            className="flex h-5 w-5 items-center justify-center rounded-full text-cream-400 transition-colors hover:bg-shell-600 hover:text-cream-50"
          >
            <svg viewBox="0 0 10 10" className="h-2.5 w-2.5" aria-hidden="true">
              <path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {!online && <Offline />}
        {online && stage === 'loading' && <Centered>{t('spotify.checking')}</Centered>}

        {online && stage === 'setup' && (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <SetupSteps onConfigured={() => void refresh()} />
          </div>
        )}

        {online && stage === 'connecting' && (
          <Centered>
            {t('spotify.waiting')}
            <span className="mt-1 block text-meta text-cream-400/70">
              {t('spotify.waitingHint')}
            </span>
          </Centered>
        )}

        {online && stage === 'disconnected' && (
          <div className="space-y-3 px-4 py-3 text-center">
            <p className="text-body text-cream-400">
              {t('spotify.savedId')}
            </p>
            <button
              type="button"
              onClick={() => void connect()}
              className="rounded-full bg-brass-600 px-4 py-1.5 text-meta font-medium tracking-wide text-on-accent uppercase transition-colors hover:bg-brass-500"
            >
              {t('spotify.connect')}
            </button>
            {error && (
              <p className="rounded bg-red-950/70 px-2 py-1.5 text-left text-meta leading-snug text-red-200">
                {error}
              </p>
            )}
            <button
              type="button"
              onClick={() => void changeClientId()}
              className="block w-full text-meta text-cream-400 underline-offset-2 transition-colors hover:text-brass-400 hover:underline"
            >
              {t('spotify.changeId')}
            </button>
          </div>
        )}

        {online && stage === 'connected' && (
          <div className="groove-drawer-list flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-1 pb-5">
            {/* The shelves, or the reason there are none. Nothing that
                already worked is taken away to ask: search needs no scope at
                all, and the old grant still plays music. Only the part that
                cannot be built without permission says that it needs some.

                Every one is a row of the same shape. What was heard lately
                comes first, then what it suggests, then what somebody chose to
                keep — liked songs, the most played, their own playlists. The
                front page is a scroll now, as a record shop's front is a wall:
                the rows somebody reaches for most are at eye level.

                Search is not here any more. It was `flex-1` beside the crates,
                which split the drawer's height evenly between a shelf somebody
                is looking at and a box somebody is not — see `SearchLayer`. */}
            {blocking.length === 0 && (
              <ArrangedShelves
                arranging={arranging}
                order={order}
                onOrder={reorder}
                hidden={hidden}
                onHidden={hide}
                items={[
                  { id: 'recent', label: t('home.recent'), node: <RecentShelf /> },
                  { id: 'opened', label: t('home.opened'), node: <OpenedShelf /> },
                  { id: 'radios', label: t('radio.shelf'), node: <RadioShelf /> },
                  { id: 'genres', label: t('home.genresHeading'), node: <GenreShelves /> },
                  {
                    id: 'liked',
                    label: t('home.liked'),
                    node: <SavedShelf allowed={!missing.includes(LIKED_SCOPE)} onAllow={() => void connect()} />,
                  },
                  { id: 'top', label: t('spotlight.top'), node: <SpotlightStrip which="top" /> },
                  { id: 'topAlbums', label: t('home.topAlbums'), node: <TopAlbumsShelf /> },
                  { id: 'playlists', label: t('spotify.playlistsShelf'), node: <SpotifyCrates /> },
                ]}
              />
            )}
            {blocking.length > 0 && (
              <div className="shrink-0 space-y-1.5 rounded-md bg-shell-900/50 p-2">
                <p className="text-body text-cream-200">{t('spotify.reauthLead')}</p>
                <p className="text-meta leading-snug text-cream-400">{t('spotify.reauthRest')}</p>
                <button
                  type="button"
                  onClick={() => void connect()}
                  className="rounded-full bg-brass-600 px-3 py-1 text-meta font-medium tracking-wide text-on-accent uppercase transition-colors hover:bg-brass-500"
                >
                  {t('spotify.reauthorise')}
                </button>
                {error && (
                  <p className="rounded bg-red-950/70 px-2 py-1.5 text-meta leading-snug text-red-200">
                    {error}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* The search over the window and a crate over the drawer, never both
          at once: opening a playlist from the search closes the search, and
          the crate grows out of the row it was found on. */}
      <SearchSheet
        open={online && searching !== null}
        label={t('spotify.searchHeading')}
        magnifier={magnifier}
        onClose={closeSearch}
      >
        {online && searching !== null && <SpotifySearch opensWith={searching} onChosen={closeSearch} />}
      </SearchSheet>
      {online && opened && openOrigin && (
        <OpenCrate playlist={opened} readOnly={onShelf === null} origin={openOrigin} onClose={closeCrate} />
      )}

      <SheetPresence show={askingSignOut}>
        {askingSignOut && (
          <RemoveSheet
            label={t('spotify.signOut')}
            title={t('spotify.signOutTitle')}
            body={t('spotify.signOutBody')}
            action={t('spotify.signOut')}
            onClose={() => setAskingSignOut(false)}
            onRemove={() => void disconnect()}
          />
        )}
      </SheetPresence>
    </aside>
  );
}

/**
 * No network, said once and plainly, with the way out of it.
 *
 * A Wi-Fi sign struck through, because that is the picture everybody already
 * reads as this; and a line underneath saying the other side still plays, so
 * that nobody concludes the whole app has stopped.
 */
function Offline() {
  const t = useT();
  return (
    <div role="status" className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <svg
        viewBox="0 0 24 24"
        className="h-9 w-9 text-brass-400/80"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M2.5 8.8a15 15 0 0 1 19 0" />
        <path d="M5.6 12.2a10.4 10.4 0 0 1 12.8 0" />
        <path d="M8.8 15.6a5.6 5.6 0 0 1 6.4 0" />
        <circle cx="12" cy="19" r="0.9" fill="currentColor" stroke="none" />
        <path d="M3.5 3.5l17 17" />
      </svg>
      <p className="text-body leading-relaxed text-cream-100">{t('spotify.offline')}</p>
      <p className="text-meta leading-relaxed text-cream-400">{t('spotify.offlineLocal')}</p>
    </div>
  );
}

/**
 * Whose Spotify this is: the first letter of their name in a brass coin, and
 * their name, and under it the way to sign out.
 *
 * A menu of one for now, which is still the right shape: the name says whose
 * account the shelves are, and signing out is somewhere one goes to on
 * purpose rather than a word sitting among the icons waiting to be pressed by
 * accident — it asks first all the same.
 */
/** The front page's shelves, in the order they come before anybody moves them. */
const HOME_SHELVES = ['recent', 'opened', 'radios', 'genres', 'liked', 'top', 'topAlbums', 'playlists'];

/**
 * Loosens the shelves to be put in order, and fixes them again.
 *
 * A word rather than an icon: what it does is not a thing anyone has a
 * picture for. Lit while arranging, so the way out is the brightest thing in
 * the row.
 */
function ArrangeButton({ arranging, onPress }: { arranging: boolean; onPress: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      aria-pressed={arranging}
      onClick={onPress}
      className={`flex h-6 items-center rounded-full px-3 text-meta transition-colors ${
        arranging
          ? 'bg-brass-600 font-medium text-on-accent hover:bg-brass-500'
          : 'groove-inset text-cream-400 ring-1 ring-[var(--color-edge)] hover:text-cream-100 hover:ring-brass-500/60'
      }`}
    >
      {arranging ? t('home.done') : t('home.arrange')}
    </button>
  );
}

function AccountMenu({ name, onSignOut }: { name: string; onSignOut: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Taken, or the shell would close the whole drawer with it.
      e.stopImmediatePropagation();
      setOpen(false);
    };
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener('pointerdown', away, true);
      window.removeEventListener('keydown', key, true);
    };
  }, [open]);

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={t('spotify.account', { name })}
        onClick={() => setOpen((was) => !was)}
        className={`flex h-6 max-w-36 items-center gap-1.5 rounded-full py-0.5 pr-2 pl-0.5 text-meta text-cream-200 transition-colors ${
          open ? 'bg-shell-600' : 'bg-shell-900/40 hover:bg-shell-600'
        }`}
      >
        <span
          aria-hidden="true"
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-brass-600 text-label font-semibold text-on-accent"
        >
          {name.trim().charAt(0).toLocaleUpperCase() || '♪'}
        </span>
        {/* Somebody's name, in whatever language it is in. */}
        <span lang="" className="min-w-0 truncate">
          {name}
        </span>
        <svg viewBox="0 0 10 10" className="h-2 w-2 shrink-0 text-cream-400" aria-hidden="true">
          <path d="M2 3.5 5 6.5l3-3" stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div
          role="menu"
          className="absolute top-full right-0 z-30 mt-1 min-w-36 rounded-md groove-surface p-1 ring-1 ring-[var(--color-edge)] shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onSignOut();
            }}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-meta text-cream-100 transition-colors hover:bg-shell-600"
          >
            <svg viewBox="0 0 12 12" className="h-3 w-3 text-cream-400" aria-hidden="true" fill="none">
              <path d="M5 2H2.5v8H5M8 3.5 10.5 6 8 8.5M10.5 6H4.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {t('spotify.signOut')}
          </button>
        </div>
      )}
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center px-6">
      <p className="text-center text-body leading-relaxed text-cream-400">{children}</p>
    </div>
  );
}
