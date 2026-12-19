import { useT } from '@/core/i18n';

/**
 * Which overlay a button opens.
 *
 * The id and the label used to be the same string — `label="Library"` picked
 * both the icon and the text. That works until the text is translated, at which
 * point the icon lookup starts missing in Turkish and every button turns into
 * the library. The id is the id now; the label is looked up from it.
 */
export type PanelId = 'library' | 'playlists' | 'spotify' | 'settings' | 'lyrics' | 'queue' | 'equaliser';

const ICONS: Record<PanelId, React.ReactNode> = {
  library: <path d="M4 5v14M8 5v14M12 6l6 13" strokeLinecap="round" />,
  playlists: (
    <>
      <path d="M4 7h11M4 12h11M4 17h7" strokeLinecap="round" />
      <path d="M18 12v7l4-3.5z" fill="currentColor" stroke="none" />
    </>
  ),
  spotify: (
    <path
      d="M12 2a10 10 0 100 20 10 10 0 000-20zm4.4 14.5a.75.75 0 01-1.03.25c-2.82-1.72-6.37-2.11-10.55-1.16a.75.75 0 11-.33-1.46c4.57-1.04 8.5-.59 11.66 1.34a.75.75 0 01.25 1.03zm1.18-2.86a.94.94 0 01-1.29.31c-3.23-1.98-8.15-2.56-11.96-1.4a.94.94 0 11-.55-1.8c4.36-1.32 9.78-.68 13.49 1.6a.94.94 0 01.31 1.29zm.1-2.98C13.82 8.36 7.6 8.15 4.9 8.97a1.12 1.12 0 11-.65-2.15c3.1-.94 9.97-.7 14.2 1.81a1.12 1.12 0 11-1.14 1.93z"
      fill="currentColor"
      stroke="none"
    />
  ),
  // Records stacked one behind another, the front one turned to face you: what
  // is coming, in order.
  queue: (
    <>
      <circle cx="9" cy="12" r="5.5" />
      <circle cx="9" cy="12" r="1" fill="currentColor" stroke="none" />
      <path d="M15 7.2a6.5 6.5 0 0 1 0 9.6M18.5 5a9.5 9.5 0 0 1 0 14" strokeLinecap="round" />
    </>
  ),
  // A speech line with a note: words to a song. The panel is a development
  // build's alone for now.
  lyrics: (
    <>
      <path d="M4 6h10M4 10h10M4 14h6" strokeLinecap="round" />
      <circle cx="17" cy="17" r="2" />
      <path d="M19 17V9l2 1" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  // Three sliders, each set somewhere else: what an equaliser has looked like
  // on the front of everything for fifty years.
  equaliser: (
    <>
      <path d="M6 4v16M12 4v16M18 4v16" strokeLinecap="round" />
      <circle cx="6" cy="15" r="2" fill="currentColor" stroke="none" />
      <circle cx="12" cy="8" r="2" fill="currentColor" stroke="none" />
      <circle cx="18" cy="13" r="2" fill="currentColor" stroke="none" />
    </>
  ),
  // A gear. Worked out rather than drawn by hand: six teeth at even angles,
  // each a flat-topped trapezoid between two circles. The hand-drawn one had
  // teeth of four different sizes, and at fourteen pixels that read as a
  // crumpled star rather than as anything that turns.
  settings: (
    <>
      <circle cx="12" cy="12" r="2.8" />
      <path
        d="M9.72 5.38L9.92 2.63A9.6 9.6 0 0 1 14.08 2.63L14.28 5.38A7 7 0 0 1 16.59 6.72L19.08 5.51A9.6 9.6 0 0 1 21.16 9.11L18.87 10.66A7 7 0 0 1 18.87 13.34L21.16 14.89A9.6 9.6 0 0 1 19.08 18.49L16.59 17.28A7 7 0 0 1 14.28 18.62L14.08 21.37A9.6 9.6 0 0 1 9.92 21.37L9.72 18.62A7 7 0 0 1 7.41 17.28L4.92 18.49A9.6 9.6 0 0 1 2.84 14.89L5.13 13.34A7 7 0 0 1 5.13 10.66L2.84 9.11A9.6 9.6 0 0 1 4.92 5.51L7.41 6.72A7 7 0 0 1 9.72 5.38Z"
        strokeLinejoin="round"
      />
    </>
  ),
};

interface PanelButtonProps {
  panel: PanelId;
  open: boolean;
  onToggle: () => void;
  controls: string;
  /**
   * A mark saying there is something inside worth opening for.
   *
   * A dot rather than a count or a word: this row is icon-only because four
   * buttons and a volume knob are most of a 340px window, and anything with
   * text in it would have to resize when the language changes.
   */
  badge?: string | undefined;
  /** The button itself, for something that has to know where it is on screen. */
  buttonRef?: React.Ref<HTMLButtonElement>;
  /** A carried record is over this and would be taken. */
  offered?: boolean;
  /** Nothing for it to open onto just now. */
  disabled?: boolean;
}

/**
 * Opens one of the stage overlays.
 *
 * Icon-only: four of these plus the volume knob is most of a 340px row, and the
 * tooltip carries the name — which also means the row does not resize when the
 * language changes, since none of these labels are drawn.
 */
export function PanelButton({
  panel,
  open,
  onToggle,
  controls,
  badge,
  buttonRef,
  offered = false,
  disabled = false,
}: PanelButtonProps) {
  const t = useT();
  const name = t(`panel.${panel}`);

  return (
    <button
      ref={buttonRef}
      type="button"
      data-snow="round"
      disabled={disabled}
      // The badge joins the label rather than being drawn and left unsaid: a
      // dot is not something a screen reader can report on its own.
      aria-label={`${open ? t('panel.close', { name }) : t('panel.open', { name })}${
        badge ? ` — ${badge}` : ''
      }`}
      aria-expanded={open}
      aria-controls={controls}
      title={badge ? `${name} — ${badge}` : name}
      onClick={onToggle}
      className={`relative flex h-7 w-7 items-center justify-center rounded-full transition-[color,background-color,transform,box-shadow] ${
        offered ? 'groove-queue-offered ' : ''
      }${disabled ? 'cursor-default opacity-35 ' : ''}${
        open
          ? 'bg-brass-600 text-on-accent'
          : 'bg-shell-700 text-cream-200 hover:bg-shell-600 hover:text-cream-50'
      }`}
    >
      {badge && (
        <span
          aria-hidden="true"
          // Ringed in the shell's own colour so it reads as sitting on top of
          // the button rather than as part of its edge.
          className="absolute -top-px -right-px h-2 w-2 rounded-full bg-brass-400 ring-2 ring-shell-900"
        />
      )}
      <svg
        viewBox="0 0 24 24"
        className="h-3.5 w-3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        aria-hidden="true"
      >
        {ICONS[panel]}
      </svg>
    </button>
  );
}
