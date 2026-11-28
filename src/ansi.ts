import { AnsiUp } from 'ansi_up';

// Some paths (copy-paste, log shippers) turn ESC into its visible symbol U+241B; treat it as ESC.
const VISIBLE_ESC = /␛(?=[[\]])/g;

/**
 * Log text with ANSI SGR codes (colors, bold, dim, ...) as HTML. HTML in the text is escaped.
 * The 16 standard colors become ansi-*-fg / ansi-*-bg classes (styled in styles.css for the log
 * panel); 256-color and truecolor codes become inline styles. A new converter per call, because
 * AnsiUp keeps state between calls and each call gets the whole text.
 */
export function ansiToHtml(text: string): string {
  const au = new AnsiUp();
  au.use_classes = true;
  return au.ansi_to_html(text.replace(VISIBLE_ESC, '\x1b'));
}

// CSI sequences (ESC [ ... final byte) and OSC sequences (ESC ] ... BEL or ESC \).
const ANSI = /[\x1b␛](?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

/** Log text without escape sequences, for copying. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}
