/** Text for a terminal: control characters other than newline and tab are replaced. Not for JSON output. */
export const plain = (text: string): string =>
  // oxlint-disable-next-line no-control-regex
  text.replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '\ufffd')
