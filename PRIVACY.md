# Privacy

Groovium has no servers, no accounts of its own, no analytics and no telemetry.
Nothing about you or how you use it is sent to the people who make it.

It does talk to a few outside services. One of them it contacts on its own; the
others only once you have set them up or turned them on yourself. This page
says which, when, and what goes to each.

## What it contacts

### GitHub — automatically, to check for updates

At launch, and then at most once every six hours while it is running, Groovium
fetches a small file from this repository's releases on `github.com` to see
whether a newer version exists. If one does and you choose to install it, the
installer is downloaded from the same place.

Nothing is sent with that request beyond what any web request carries — your IP
address and a user agent. Groovium does not add anything to it. GitHub's own
[privacy statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement)
covers what GitHub does with requests it receives.

This is the only network request Groovium makes without you having set
something up first. There is currently no setting to turn it off.

### Spotify — only after you connect an account

Nothing goes to Spotify until you enter a Client ID and sign in. After that,
Groovium talks to `accounts.spotify.com` to sign you in and keep the session
alive, to `api.spotify.com` for searching, playing, your playlists and what you
have recently played or have on repeat, and loads Spotify's Web Playback SDK
and cover art from Spotify's own servers. What Spotify does with that is covered
by [Spotify's privacy policy](https://www.spotify.com/legal/privacy-policy/).

Signing out stops all of it.

### Music like yours — only while infinite play, a radio or the genre shelves are on

Infinite play is off until you press **∞**, a radio until you pick one, and the
front page's genre shelves need Spotify connected. While one of them is finding
music, the artist and title of the songs it starts from are sent to find songs
like them, and for the shelves, the names of the artists you play most:

- `music.youtube.com`, YouTube Music, for the songs its radio would play after
  a song. Groovium uses the same addresses YouTube Music's own web page uses; it
  is not a published API, and no Google account is involved. See
  [Google's privacy policy](https://policies.google.com/privacy).
- `music.163.com`, NetEase Cloud Music, a music service based in China, for its
  similar songs when YouTube Music has nothing. The same kind of address as for
  lyrics below, without an account. See
  [NetEase Cloud Music](https://music.163.com).
- `api.listenbrainz.org`, `labs.api.listenbrainz.org` and `musicbrainz.org`,
  ListenBrainz's and MusicBrainz's open data, for similar songs and artists, an
  artist's genres and a genre's songs. See the
  [MetaBrainz privacy policy](https://metabrainz.org/privacy).
- `api.deezer.com`, Deezer, for similar artists and their best-known songs. See
  [Deezer's privacy policy](https://www.deezer.com/legal/personal-datas).

Nothing about you goes with them, and nothing you listen to is submitted
anywhere: these are questions about songs, not a record of your listening. A
ListenBrainz user token is optional. If you add one (Settings › Connections), it
goes with the requests to ListenBrainz that need it, and lets ListenBrainz
recognise more songs; it is not used to submit anything.

### An artist's page — only when you open one

Spotify no longer says which of an artist's songs are played most. When you
open an artist's page, the artist's name is sent to `api.deezer.com`, Deezer,
which answers with their best-known songs, and the page puts Spotify's songs
in that order. Nothing about you goes with it. See
[Deezer's privacy policy](https://www.deezer.com/legal/personal-datas).

### LRCLIB and NetEase — only while lyrics are on

Lyrics are off until you press the lyrics button. While they are on, the title,
artist, album and length of the Spotify song that is playing are sent to
`lrclib.net`, an open lyrics database, to find its lyrics. If LRCLIB has no
timed lyrics for it, the title (with things like "Remastered" or "feat." taken off) and the first
artist are also sent to `music.163.com`, NetEase Cloud Music, a music service
based in China. Groovium uses the same address NetEase's own web player uses; it
is not a published API. See [LRCLIB](https://lrclib.net) and
[NetEase Cloud Music](https://music.163.com).

If you switch a song to the other source ("Get them from … instead"), only that
source is asked for it from then on — NetEase too, even when LRCLIB has timed
lyrics. Which source you chose for which song is kept in the app's own browser
storage on your computer.

Nothing is sent while lyrics are off. The lyrics found are kept in memory while
the app is open and are not written anywhere.

If you move a song's lyrics to fit it ("Timing"), where you put them is kept on
your computer: for a Spotify song in `lyrics-timing.json` in
`%APPDATA%\com.groovium.desktop`, for a song on this computer in the file its
lyrics are saved in. It is not sent anywhere. Settings › General can export the
Spotify songs' timings to a file you choose and import them from one, to carry
them to another computer. To draw the shape of a song on this computer behind
the lines, Groovium reads its own copy of the file; that stays on your computer
too.

**Matching lyrics by hand.** A song on this computer is never looked up on its
own: it has no lyrics until you search for them yourself and choose some. A
Spotify song's lyrics can be chosen the same way, when none were found, the
sources could not be reached, or the ones found are wrong.
Whatever you type in that search is sent to `lrclib.net` and `music.163.com`,
and so are requests for the lyrics of the results NetEase lists, to show which
have timings. The lyrics you choose are saved on your computer: for a song on
this computer in the library folder beside the song, deleted when you clear the
match or remove the song; for a Spotify song in `lyrics-chosen.json` in
`%APPDATA%\com.groovium.desktop`, deleted when you remove your choice. Settings
› General exports and imports these with the Spotify songs' timings. Groovium
does not check them and does not guarantee that they are correct.

## What stays on your computer

- **Your music files.** Local tracks are copied into Groovium's library folder
  and played from there — or, if you add them without copying, played from
  where they are, with their place on your disk written in the library index.
  Either way they are never uploaded anywhere. A song added without copying
  keeps its cover and any lyrics you matched in the library folder; removing
  it from Groovium removes those and leaves the file itself alone.
- **Settings, playlists, the library index, the last session, the window's
  position, and the Spotify songs' lyrics timings and the lyrics you chose for
  them**, in
  `%APPDATA%\com.groovium.desktop`. The Spotify Client ID you entered is
  kept here too.
- **Spotify's sign-in tokens, and the ListenBrainz token if you added one**,
  in Windows Credential Manager rather than in a file.
- **A copy of your Spotify playlists**, in
  `%LOCALAPPDATA%\com.groovium.desktop\spotify-cache.json`: the list of
  playlists you made, and the songs in the last twelve you opened or played,
  so the drawer opens without waiting and a playlist is not read again when it
  has not changed. It is checked against Spotify whenever it is used. Signing
  out of Spotify deletes it.
- **A log file**, in `%LOCALAPPDATA%\com.groovium.desktop\logs`, recording what
  went wrong so a fault can be looked into afterwards. It never leaves your
  computer unless you send it to someone. Tokens, keys, the Client ID and what
  you searched for are removed from it before it is written.

Uninstalling removes the app. Tick "Delete the application data" in the
uninstaller to remove both folders above as well. Spotify's sign-in tokens and
the ListenBrainz token are not in either folder and the uninstaller leaves them,
so sign out of Spotify and forget the ListenBrainz token (Settings ›
Connections) in Groovium before uninstalling — that deletes them from
Credential Manager.

## Questions

Open an [issue](https://github.com/MuratBicici/Groovium/issues).
