'use strict';

const fsp = require('fs/promises');

class Logger {
  constructor(file) {
    this.file = file;
    this.buffer = [];
    this.maxBuffer = 2000;
  }

  _fmt(level, msg) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    return `${ts} [${level}] ${msg}`;
  }

  _push(line) {
    console.log(line);
    this.buffer.push(line);
    if (this.buffer.length > this.maxBuffer) {
      this.buffer.splice(0, this.buffer.length - this.maxBuffer);
    }
    fsp.appendFile(this.file, line + '\n').catch(() => {});
  }

  info(msg) { this._push(this._fmt('INFO', msg)); }
  warn(msg) { this._push(this._fmt('WARN', msg)); }
  error(msg) { this._push(this._fmt('ERROR', msg)); }

  tail(n) { return this.buffer.slice(-(n || 200)); }

  async readTail(n) {
    try {
      const data = await fsp.readFile(this.file, 'utf8');
      return data.split('\n').filter(Boolean).slice(-(n || 200));
    } catch {
      return this.tail(n);
    }
  }
}

module.exports = Logger;
