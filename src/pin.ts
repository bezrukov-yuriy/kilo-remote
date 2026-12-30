/**
 * PIN rendered large — five rows of three columns per digit: for the terminal banner (CLI)
 * and the VS Code extension panel.
 */
const DIGITS: Readonly<Record<string, string[]>> = {
  '0': ['███', '█ █', '█ █', '█ █', '███'],
  '1': [' █ ', '██ ', ' █ ', ' █ ', '███'],
  '2': ['███', '  █', '███', '█  ', '███'],
  '3': ['███', '  █', '███', '  █', '███'],
  '4': ['█ █', '█ █', '███', '  █', '  █'],
  '5': ['███', '█  ', '███', '  █', '███'],
  '6': ['███', '█  ', '███', '█ █', '███'],
  '7': ['███', '  █', '  █', '  █', '  █'],
  '8': ['███', '█ █', '███', '█ █', '███'],
  '9': ['███', '█ █', '███', '  █', '███'],
};

/** PIN rendered large — five rows of three columns per digit; an unknown character is a blank column. */
export function bigPin(pin: string): string[] {
  const rows: string[] = ['', '', '', '', ''];
  for (const digit of pin) {
    const glyph = DIGITS[digit] ?? ['   ', '   ', '   ', '   ', '   '];
    glyph.forEach((row, i) => {
      rows[i] = `${rows[i] ?? ''} ${row}  `;
    });
  }
  return rows;
}
