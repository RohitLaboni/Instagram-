const axios = require('axios');
const cheerio = require('cheerio');

let igdl = null;
try {
  igdl = require('ab-downloader').igdl;
} catch (e) {
  // only ignore "not installed"; surface real errors
  if (e.code !== 'MODULE_NOT_FOUND') console.warn('ab-downloader load error:', e.message);
}

const IGDL_TIMEOUT = 15000;

const isVideoUrl = (u) => typeof u === 'string' && /\.mp4(\?|$)|video/i.test(u);
const isImageUrl = (u) => typeof u === 'string' && /\.(jpe?g|png|webp)(\?|$)|image/i.test(u);

// make relative / protocol-relative links absolute
function absolutize(u, base = 'https://insta-save.net') {
  if (!u) return null;
  if (u.startsWith('//')) return 'https:' + u;
  if (u.startsWith('/')) return base + u;
  return u;
}

function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(`${label} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

const first = (v) => (Array.isArray(v) ? v[0] : v) || null;

/**
 * Map ab-downloader output to { JPEG, MP4, ... }.
 * Output shape varies by version: array, { data: [...] }, or a single object.
 */
function mapIgdlResult(d) {
  if (!d) return null;
  const list = Array.isArray(d) ? d : Array.isArray(d.data) ? d.data : [d.data || d];
  const items = list.filter(Boolean);
  if (!items.length) return null;

  let MP4 = null;
  let JPEG = null;

  for (const it of items) {
    // explicit keys first
    const video = first(it.MP4 || it.mp4 || it.video || it.videoUrl);
    const image = first(it.JPEG || it.jpeg || it.image || it.imageUrl);
    // generic "url" / "downloadUrl" must be classified, not assumed to be video
    const generic = first(it.url || it.downloadUrl);

    if (!MP4) MP4 = video || (isVideoUrl(generic) && !isImageUrl(generic) ? generic : null);
    if (!JPEG) JPEG = image || (isImageUrl(generic) && !isVideoUrl(generic) ? generic : null) || first(it.thumbnail || it.thumb);
  }

  const item = items[0];
  return {
    JPEG,
    MP4,
    likes: item.likes || item.likeCount || null,
    comments: item.comments || item.commentCount || null,
    description: item.description || item.caption || item.title || null,
    profileName: item.profileName || item.username || item.author || null,
    timeAgo: item.timeAgo || item.time || item.published || null,
    raw: d,
  };
}

async function instaSave(url) {
  if (!url) throw new Error('missing url');

  // 1) ab-downloader, if installed
  if (igdl) {
    try {
      const data = await withTimeout(igdl(url), IGDL_TIMEOUT, 'igdl');
      const mapped = mapIgdlResult(data);
      if (mapped && (mapped.MP4 || mapped.JPEG)) return mapped;
      console.warn('igdl returned but no media found, falling back to scraper');
    } catch (err) {
      console.warn('igdl failed:', (err && err.message) || err);
    }
  }

  // 2) Fallback: insta-save.net
  const resp = await axios.get('https://insta-save.net/content.php', {
    params: { url },
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://insta-save.net/' },
    timeout: 10000,
  });

  let j = resp.data;
  if (typeof j === 'string') {
    try {
      j = JSON.parse(j);
    } catch (e) {
      throw new Error('scrape-fail: invalid response');
    }
  }
  if (!j || j.status !== 'ok' || !j.html) throw new Error('scrape-fail');

  const $ = cheerio.load(j.html);

  // FIX: cheerio objects are always truthy, so `a || b` never fell back. Check .length.
  const selectors = [
    '#download_content .col-md-4.position-relative',
    '#download_content .download',
    '.download_content .col-md-4',
  ];
  let el = null;
  for (const s of selectors) {
    const found = $(s).first();
    if (found.length) {
      el = found;
      break;
    }
  }

  let jpg = null;
  let mp4 = null;
  let description = null;
  let profileName = null;
  let likes = null;
  let comments = null;
  let timeAgo = null;

  if (el) {
    jpg = el.find('img.load').attr('src') || el.find('img').attr('src') || null;
    mp4 = el.find('a.btn.bg-gradient-success').attr('href') || el.find('a.download-video').attr('href') || null;
    description = el.find('p.text-sm').text().trim() || null;
    profileName = el.find('p.text-sm a').text().trim() || null;

    const stats = el.find('.stats small').toArray().map((s) => $(s).text().trim());
    likes = stats[0] || null;
    comments = stats[1] || null;
    timeAgo = stats[2] || null;
  } else {
    jpg = $('img').first().attr('src') || null;
    // FIX: `$=".mp4"` missed links with query strings
    mp4 = $('a[href*=".mp4"]').first().attr('href') || null;
    description = $('meta[name="description"]').attr('content') || null;
  }

  // FIX: the download button on an image post can point to an image, not a video
  mp4 = absolutize(mp4);
  jpg = absolutize(jpg);
  if (mp4 && isImageUrl(mp4) && !isVideoUrl(mp4)) {
    if (!jpg) jpg = mp4;
    mp4 = null;
  }

  return { JPEG: jpg, MP4: mp4, likes, comments, description, profileName, timeAgo, raw: j };
}

module.exports = instaSave;
