/**
 * Production zero-dependency 2D VT100 / xterm-256color Terminal Emulator.
 *
 * Supports:
 * - Full stateful escape parser (handles escape sequences split across WebSocket chunks)
 * - 2D cell grid + scrollback + DECSTBM scroll regions + Alternate Screen (?1049h/?1049l)
 * - CSI cursor movement (A/B/C/D/E/F/G/H/f/d), line/display erase (J/K/L/M/@/P/X/S/T)
 * - ESC sequences (7/8 save/restore, =/> keypad modes, D/E/M index, c reset, charset designators)
 * - OSC / DCS / APC stripping without leaking payload bytes
 * - DSR cursor position reply (CSI 6 n -> ESC [ row ; col R) for Python 3.14 _pyrepl & readline
 * - SGR attributes: bold, dim, italic, underline, inverse, 16-color, 256-color, 24-bit RGB
 * - Bracketed paste (?2004h) & application cursor keys (?1h)
 */

const ANSI_16 = [
  "#1e293b", "#f87171", "#34d399", "#fbbf24",
  "#60a5fa", "#c084fc", "#22d3ee", "#e2e8f0",
  "#64748b", "#fca5a5", "#6ee7b7", "#fde68a",
  "#93c5fd", "#d8b4fe", "#67e8f9", "#ffffff",
];

function ansi256ToHex(idx) {
  const n = Math.max(0, Math.min(255, idx | 0));
  if (n < 16) return ANSI_16[n];
  if (n < 232) {
    const k = n - 16;
    const b = k % 6;
    const g = Math.floor(k / 6) % 6;
    const r = Math.floor(k / 36);
    const toByte = (v) => (v === 0 ? 0 : 55 + v * 40);
    return `rgb(${toByte(r)},${toByte(g)},${toByte(b)})`;
  }
  const gray = 8 + (n - 232) * 10;
  return `rgb(${gray},${gray},${gray})`;
}

function defaultAttr() {
  return {
    fg: null,
    bg: null,
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    inverse: false,
  };
}

function cloneAttr(a) {
  return {
    fg: a.fg,
    bg: a.bg,
    bold: a.bold,
    dim: a.dim,
    italic: a.italic,
    underline: a.underline,
    inverse: a.inverse,
  };
}

function makeBlankCell(attr = null) {
  return {
    ch: " ",
    fg: attr ? attr.fg : null,
    bg: attr ? attr.bg : null,
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    inverse: false,
  };
}

function makeBlankLine(cols, attr = null) {
  const row = new Array(cols);
  for (let i = 0; i < cols; i++) row[i] = makeBlankCell(attr);
  return row;
}

export class VT100Emulator {
  /**
   * @param {object} [options]
   * @param {number} [options.cols]
   * @param {number} [options.rows]
   * @param {number} [options.maxScrollback]
   * @param {(reply: string) => void} [options.onResponse]
   */
  constructor(options = {}) {
    this.cols = Math.max(10, options.cols || 80);
    this.rows = Math.max(4, options.rows || 24);
    this.maxScrollback = options.maxScrollback ?? 1000;
    this.onResponse = options.onResponse || null;
    this.reset();
  }

  reset() {
    this.lines = [];
    for (let i = 0; i < this.rows; i++) this.lines.push(makeBlankLine(this.cols));
    this.scrollback = [];
    this.altSaved = null;
    this.inAltScreen = false;
    this.r = 0;
    this.c = 0;
    this.wrapPending = false;
    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;
    this.attr = defaultAttr();
    this.savedCursor = { r: 0, c: 0, attr: defaultAttr() };
    this.cursorVisible = true;
    this.bracketedPaste = false;
    this.appCursorKeys = false;

    // Parser state: "normal" | "esc" | "esc_skip1" | "csi" | "osc" | "osc_esc" | "str" | "str_esc"
    this._state = "normal";
    this._csiBuf = "";
  }

  clearScrollback() {
    this.scrollback = [];
  }

  resize(nextCols, nextRows) {
    const cols = Math.max(10, nextCols | 0);
    const rows = Math.max(4, nextRows | 0);
    if (cols === this.cols && rows === this.rows) return;

    const resized = [];
    for (let i = 0; i < this.lines.length; i++) {
      const oldRow = this.lines[i];
      const newRow = makeBlankLine(cols);
      const copyLen = Math.min(oldRow.length, cols);
      for (let j = 0; j < copyLen; j++) newRow[j] = oldRow[j];
      resized.push(newRow);
    }

    while (resized.length < rows) resized.push(makeBlankLine(cols));
    if (resized.length > rows) {
      const extra = resized.length - rows;
      // Push excess top lines to scrollback when shrinking primary screen
      if (!this.inAltScreen) {
        const dropped = resized.splice(0, extra);
        for (const line of dropped) this._pushScrollback(line);
        this.r = Math.max(0, this.r - extra);
      } else {
        resized.length = rows;
      }
    }

    this.cols = cols;
    this.rows = rows;
    this.lines = resized;
    this.scrollTop = 0;
    this.scrollBottom = rows - 1;
    this.r = Math.max(0, Math.min(rows - 1, this.r));
    this.c = Math.max(0, Math.min(cols - 1, this.c));
    this.wrapPending = false;
  }

  write(data) {
    if (!data) return;
    const str = String(data);
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      const code = str.charCodeAt(i);

      if (this._state === "normal") {
        if (code === 0x1b) {
          this._state = "esc";
        } else if (code === 0x0d) {
          this.c = 0;
          this.wrapPending = false;
        } else if (code === 0x0a || code === 0x0b || code === 0x0c) {
          this._lineFeed();
        } else if (code === 0x08) {
          this.wrapPending = false;
          if (this.c > 0) this.c--;
        } else if (code === 0x09) {
          this.wrapPending = false;
          this.c = Math.min(this.cols - 1, (Math.floor(this.c / 8) + 1) * 8);
        } else if (code === 0x07 || code === 0x00 || code === 0x0e || code === 0x0f) {
          // Ignore BEL / NUL / SO / SI
        } else if (code >= 0x20 && code !== 0x7f) {
          this._putChar(ch);
        }
        continue;
      }

      if (this._state === "esc") {
        if (ch === "[") {
          this._state = "csi";
          this._csiBuf = "";
        } else if (ch === "]") {
          this._state = "osc";
        } else if (ch === "P" || ch === "_" || ch === "^" || ch === "X") {
          this._state = "str";
        } else if (ch === "(" || ch === ")" || ch === "*" || ch === "+" || ch === "#" || ch === "%") {
          this._state = "esc_skip1";
        } else {
          this._handleEsc(ch);
          this._state = "normal";
        }
        continue;
      }

      if (this._state === "esc_skip1") {
        this._state = "normal";
        continue;
      }

      if (this._state === "osc") {
        if (code === 0x07) {
          this._state = "normal";
        } else if (code === 0x1b) {
          this._state = "osc_esc";
        }
        continue;
      }

      if (this._state === "osc_esc") {
        this._state = ch === "\\" ? "normal" : "osc";
        continue;
      }

      if (this._state === "str") {
        if (code === 0x1b) this._state = "str_esc";
        continue;
      }

      if (this._state === "str_esc") {
        this._state = ch === "\\" ? "normal" : "str";
        continue;
      }

      if (this._state === "csi") {
        if (code >= 0x40 && code <= 0x7e) {
          this._handleCsi(this._csiBuf, ch);
          this._csiBuf = "";
          this._state = "normal";
        } else if (code === 0x1b) {
          this._csiBuf = "";
          this._state = "esc";
        } else if (code === 0x08) {
          this.wrapPending = false;
          if (this.c > 0) this.c--;
        } else if (code === 0x0a || code === 0x0b || code === 0x0c) {
          this._lineFeed();
        } else if (code === 0x0d) {
          this.c = 0;
          this.wrapPending = false;
        } else {
          if (this._csiBuf.length < 64) this._csiBuf += ch;
        }
      }
    }
  }

  _putChar(ch) {
    if (this.wrapPending) {
      this.c = 0;
      this._lineFeed();
      this.wrapPending = false;
    }
    const row = this.lines[this.r];
    row[this.c] = {
      ch,
      fg: this.attr.fg,
      bg: this.attr.bg,
      bold: this.attr.bold,
      dim: this.attr.dim,
      italic: this.attr.italic,
      underline: this.attr.underline,
      inverse: this.attr.inverse,
    };
    if (this.c + 1 >= this.cols) {
      this.wrapPending = true;
    } else {
      this.c++;
    }
  }

  _pushScrollback(line) {
    this.scrollback.push(line);
    if (this.scrollback.length > this.maxScrollback) {
      this.scrollback.shift();
    }
  }

  _scrollUp(count = 1) {
    const n = Math.max(1, Math.min(count, this.scrollBottom - this.scrollTop + 1));
    for (let i = 0; i < n; i++) {
      const removed = this.lines.splice(this.scrollTop, 1)[0];
      if (!this.inAltScreen && this.scrollTop === 0 && this.scrollBottom === this.rows - 1) {
        this._pushScrollback(removed);
      }
      this.lines.splice(this.scrollBottom, 0, makeBlankLine(this.cols, this.attr));
    }
  }

  _scrollDown(count = 1) {
    const n = Math.max(1, Math.min(count, this.scrollBottom - this.scrollTop + 1));
    for (let i = 0; i < n; i++) {
      this.lines.splice(this.scrollBottom, 1);
      this.lines.splice(this.scrollTop, 0, makeBlankLine(this.cols, this.attr));
    }
  }

  _lineFeed() {
    this.wrapPending = false;
    if (this.r === this.scrollBottom) {
      this._scrollUp(1);
    } else if (this.r < this.rows - 1) {
      this.r++;
    }
  }

  _reverseIndex() {
    this.wrapPending = false;
    if (this.r === this.scrollTop) {
      this._scrollDown(1);
    } else if (this.r > 0) {
      this.r--;
    }
  }

  _handleEsc(ch) {
    switch (ch) {
      case "7":
        this.savedCursor = { r: this.r, c: this.c, attr: cloneAttr(this.attr) };
        break;
      case "8":
        this.r = Math.max(0, Math.min(this.rows - 1, this.savedCursor.r));
        this.c = Math.max(0, Math.min(this.cols - 1, this.savedCursor.c));
        this.attr = cloneAttr(this.savedCursor.attr);
        this.wrapPending = false;
        break;
      case "D":
        this._lineFeed();
        break;
      case "E":
        this.c = 0;
        this._lineFeed();
        break;
      case "M":
        this._reverseIndex();
        break;
      case "c":
        this.reset();
        break;
      case "=":
      case ">":
        // Application / Normal keypad mode (DECKPAM / DECKPNM) — consume cleanly
        break;
      default:
        break;
    }
  }

  _enterAltScreen() {
    if (this.inAltScreen) return;
    this.altSaved = {
      lines: this.lines,
      r: this.r,
      c: this.c,
      scrollTop: this.scrollTop,
      scrollBottom: this.scrollBottom,
      attr: cloneAttr(this.attr),
    };
    this.inAltScreen = true;
    this.lines = [];
    for (let i = 0; i < this.rows; i++) this.lines.push(makeBlankLine(this.cols));
    this.r = 0;
    this.c = 0;
    this.wrapPending = false;
    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;
  }

  _leaveAltScreen() {
    if (!this.inAltScreen || !this.altSaved) return;
    const saved = this.altSaved;
    this.altSaved = null;
    this.inAltScreen = false;
    this.lines = saved.lines;
    this.r = Math.max(0, Math.min(this.rows - 1, saved.r));
    this.c = Math.max(0, Math.min(this.cols - 1, saved.c));
    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;
    this.attr = saved.attr;
    this.wrapPending = false;
    // Re-normalize if resized while in alt screen
    if (this.lines.length !== this.rows || (this.lines[0] && this.lines[0].length !== this.cols)) {
      const targetCols = this.cols;
      const targetRows = this.rows;
      this.cols = this.lines[0]?.length || targetCols;
      this.rows = this.lines.length || targetRows;
      this.resize(targetCols, targetRows);
    }
  }

  _handleCsi(rawBuf, finalChar) {
    let prefix = "";
    let body = rawBuf;
    if (body.length > 0 && (body[0] === "?" || body[0] === ">" || body[0] === "!" || body[0] === "=")) {
      prefix = body[0];
      body = body.slice(1);
    }
    // Strip any intermediate bytes (e.g. space before 'q' for cursor style)
    const cleanBody = body.replace(/[^0-9;]/g, "");
    const rawParams = cleanBody === "" ? [] : cleanBody.split(";");
    const params = rawParams.map((p) => (p === "" ? 0 : Number.parseInt(p, 10) || 0));
    const p1 = (def = 1) => (params[0] && params[0] > 0 ? params[0] : def);

    if (prefix === "?") {
      if (finalChar === "h" || finalChar === "l") {
        const enable = finalChar === "h";
        for (const mode of params) {
          if (mode === 1) this.appCursorKeys = enable;
          else if (mode === 25) this.cursorVisible = enable;
          else if (mode === 2004) this.bracketedPaste = enable;
          else if (mode === 1049 || mode === 1047 || mode === 47) {
            if (enable) this._enterAltScreen();
            else this._leaveAltScreen();
          }
        }
      }
      return;
    }

    if (prefix) return;

    switch (finalChar) {
      case "A": // CUU
        this.wrapPending = false;
        this.r = Math.max(this.r >= this.scrollTop ? this.scrollTop : 0, this.r - p1(1));
        break;
      case "B": // CUD
        this.wrapPending = false;
        this.r = Math.min(this.r <= this.scrollBottom ? this.scrollBottom : this.rows - 1, this.r + p1(1));
        break;
      case "C": // CUF
        this.wrapPending = false;
        this.c = Math.min(this.cols - 1, this.c + p1(1));
        break;
      case "D": // CUB
        this.wrapPending = false;
        this.c = Math.max(0, this.c - p1(1));
        break;
      case "E": // CNL
        this.wrapPending = false;
        this.r = Math.min(this.rows - 1, this.r + p1(1));
        this.c = 0;
        break;
      case "F": // CPL
        this.wrapPending = false;
        this.r = Math.max(0, this.r - p1(1));
        this.c = 0;
        break;
      case "G": // CHA
      case "`":
        this.wrapPending = false;
        this.c = Math.max(0, Math.min(this.cols - 1, p1(1) - 1));
        break;
      case "d": // VPA
        this.wrapPending = false;
        this.r = Math.max(0, Math.min(this.rows - 1, p1(1) - 1));
        break;
      case "H": // CUP
      case "f": // HVP
        this.wrapPending = false;
        this.r = Math.max(0, Math.min(this.rows - 1, (params[0] || 1) - 1));
        this.c = Math.max(0, Math.min(this.cols - 1, (params[1] || 1) - 1));
        break;
      case "J": { // ED
        const mode = params[0] || 0;
        if (mode === 0) {
          for (let j = this.c; j < this.cols; j++) this.lines[this.r][j] = makeBlankCell(this.attr);
          for (let i = this.r + 1; i < this.rows; i++) this.lines[i] = makeBlankLine(this.cols, this.attr);
        } else if (mode === 1) {
          for (let i = 0; i < this.r; i++) this.lines[i] = makeBlankLine(this.cols, this.attr);
          for (let j = 0; j <= this.c; j++) this.lines[this.r][j] = makeBlankCell(this.attr);
        } else if (mode === 2 || mode === 3) {
          for (let i = 0; i < this.rows; i++) this.lines[i] = makeBlankLine(this.cols, this.attr);
          if (mode === 3) this.scrollback = [];
        }
        break;
      }
      case "K": { // EL
        const mode = params[0] || 0;
        const row = this.lines[this.r];
        if (mode === 0) {
          for (let j = this.c; j < this.cols; j++) row[j] = makeBlankCell(this.attr);
        } else if (mode === 1) {
          for (let j = 0; j <= this.c; j++) row[j] = makeBlankCell(this.attr);
        } else if (mode === 2) {
          for (let j = 0; j < this.cols; j++) row[j] = makeBlankCell(this.attr);
        }
        break;
      }
      case "L": { // IL
        if (this.r >= this.scrollTop && this.r <= this.scrollBottom) {
          const n = Math.min(p1(1), this.scrollBottom - this.r + 1);
          for (let i = 0; i < n; i++) {
            this.lines.splice(this.scrollBottom, 1);
            this.lines.splice(this.r, 0, makeBlankLine(this.cols, this.attr));
          }
          this.c = 0;
          this.wrapPending = false;
        }
        break;
      }
      case "M": { // DL
        if (this.r >= this.scrollTop && this.r <= this.scrollBottom) {
          const n = Math.min(p1(1), this.scrollBottom - this.r + 1);
          for (let i = 0; i < n; i++) {
            this.lines.splice(this.r, 1);
            this.lines.splice(this.scrollBottom, 0, makeBlankLine(this.cols, this.attr));
          }
          this.c = 0;
          this.wrapPending = false;
        }
        break;
      }
      case "@": { // ICH
        const n = Math.min(p1(1), this.cols - this.c);
        const row = this.lines[this.r];
        for (let j = this.cols - 1; j >= this.c + n; j--) row[j] = row[j - n];
        for (let j = this.c; j < this.c + n; j++) row[j] = makeBlankCell(this.attr);
        break;
      }
      case "P": { // DCH
        const n = Math.min(p1(1), this.cols - this.c);
        const row = this.lines[this.r];
        for (let j = this.c; j < this.cols - n; j++) row[j] = row[j + n];
        for (let j = this.cols - n; j < this.cols; j++) row[j] = makeBlankCell(this.attr);
        break;
      }
      case "X": { // ECH
        const n = Math.min(p1(1), this.cols - this.c);
        const row = this.lines[this.r];
        for (let j = this.c; j < this.c + n; j++) row[j] = makeBlankCell(this.attr);
        break;
      }
      case "S": // SU
        this._scrollUp(p1(1));
        break;
      case "T": // SD
        this._scrollDown(p1(1));
        break;
      case "r": { // DECSTBM
        const top = Math.max(1, params[0] || 1) - 1;
        const bottom = Math.min(this.rows, params[1] || this.rows) - 1;
        if (top < bottom) {
          this.scrollTop = top;
          this.scrollBottom = bottom;
        } else {
          this.scrollTop = 0;
          this.scrollBottom = this.rows - 1;
        }
        this.r = 0;
        this.c = 0;
        this.wrapPending = false;
        break;
      }
      case "s":
        this.savedCursor = { r: this.r, c: this.c, attr: cloneAttr(this.attr) };
        break;
      case "u":
        this.r = Math.max(0, Math.min(this.rows - 1, this.savedCursor.r));
        this.c = Math.max(0, Math.min(this.cols - 1, this.savedCursor.c));
        this.attr = cloneAttr(this.savedCursor.attr);
        this.wrapPending = false;
        break;
      case "n": // DSR
        if (this.onResponse) {
          if (params[0] === 6) this.onResponse(`\x1b[${this.r + 1};${this.c + 1}R`);
          else if (params[0] === 5) this.onResponse("\x1b[0n");
        }
        break;
      case "c": // DA1
        if (this.onResponse) this.onResponse("\x1b[?1;2c");
        break;
      case "m": // SGR
        this._handleSgr(params.length ? params : [0]);
        break;
      default:
        break;
    }
  }

  _handleSgr(params) {
    for (let i = 0; i < params.length; i++) {
      const p = params[i];
      if (p === 0) this.attr = defaultAttr();
      else if (p === 1) this.attr.bold = true;
      else if (p === 2) this.attr.dim = true;
      else if (p === 3) this.attr.italic = true;
      else if (p === 4) this.attr.underline = true;
      else if (p === 7) this.attr.inverse = true;
      else if (p === 22) {
        this.attr.bold = false;
        this.attr.dim = false;
      } else if (p === 23) this.attr.italic = false;
      else if (p === 24) this.attr.underline = false;
      else if (p === 27) this.attr.inverse = false;
      else if (p >= 30 && p <= 37) this.attr.fg = ANSI_16[p - 30];
      else if (p === 39) this.attr.fg = null;
      else if (p >= 40 && p <= 47) this.attr.bg = ANSI_16[p - 40];
      else if (p === 49) this.attr.bg = null;
      else if (p >= 90 && p <= 97) this.attr.fg = ANSI_16[p - 90 + 8];
      else if (p >= 100 && p <= 107) this.attr.bg = ANSI_16[p - 100 + 8];
      else if (p === 38 || p === 48) {
        const isFg = p === 38;
        const mode = params[i + 1];
        if (mode === 5 && i + 2 < params.length) {
          const color = ansi256ToHex(params[i + 2]);
          if (isFg) this.attr.fg = color;
          else this.attr.bg = color;
          i += 2;
        } else if (mode === 2 && i + 4 < params.length) {
          const color = `rgb(${params[i + 2] & 255},${params[i + 3] & 255},${params[i + 4] & 255})`;
          if (isFg) this.attr.fg = color;
          else this.attr.bg = color;
          i += 4;
        }
      }
    }
  }

  /**
   * Return plain-text lines (trimmed trailing spaces) of visible screen (plus optional scrollback).
   */
  getTextLines({ includeScrollback = false } = {}) {
    const src = includeScrollback && !this.inAltScreen
      ? [...this.scrollback, ...this.lines]
      : this.lines;
    return src.map((row) => row.map((cell) => cell.ch).join("").replace(/\s+$/, ""));
  }

  getVisibleText() {
    const lines = this.getTextLines();
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.join("\n");
  }
}
