'use strict';

const path = require('path');

function sanitizeDir(name) {
  return (
    (name || 'Unknown')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'Unknown'
  );
}

// Detect "S01E02", "S01 E02", "s1e2", "1x02" and return show name/season/episode.
function parseSeries(filename) {
  const base = filename.replace(/\.[^.]+$/, ''); // strip extension

  let m = /[sS](\d{1,2})[\s._-]*[eE](\d{1,3})/.exec(base);
  let idx;
  let season;
  let episode;
  if (m) {
    season = parseInt(m[1], 10);
    episode = parseInt(m[2], 10);
    idx = m.index;
  } else {
    m = /\b(\d{1,2})x(\d{1,3})\b/i.exec(base);
    if (m) {
      season = parseInt(m[1], 10);
      episode = parseInt(m[2], 10);
      idx = m.index;
    }
  }

  if (season == null) return null;

  const name = base.slice(0, idx).replace(/[\s._-]+$/g, '').trim() || 'Show';
  return { name, season, episode: episode != null ? episode : null };
}

// Final destination for a finished file based on its category.
function targetPathFor(doneDir, category, filename) {
  const safe = sanitizeDir(filename);
  if (category === 'shows') {
    const series = parseSeries(filename);
    if (series) {
      const showDir = path.join(doneDir, 'Shows', sanitizeDir(series.name));
      if (series.season != null) {
        return path.join(showDir, `Season ${series.season}`, safe);
      }
      return path.join(showDir, safe);
    }
    return path.join(doneDir, 'Shows', safe);
  }
  const folder = category === 'kids' ? 'Kids' : 'Movies';
  return path.join(doneDir, folder, safe);
}

module.exports = { sanitizeDir, parseSeries, targetPathFor };
