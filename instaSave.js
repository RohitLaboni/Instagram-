const axios = require('axios');
const cheerio = require('cheerio');

const TIMEOUT = 20000;

function tryRequire(name) {
  try {
    return require(name);
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') console.warn(`[instaSave] ${name} load error:`, e.message);
    return null;
  }
}

const abMod = tryRequire('ab-downloader');
const btchMod = tryRequire('btch-downloader');
const directMod = tryRequire('instagram-url-direct');

const isVideoUrl = (u) => typeof u === 'string' && /\.mp4(\?|$)|video/i.test(u);
const isImageUrl = (u) => typeof u === 'string' && /\.(jpe?g|png|webp)(\?|$)|image/i.test(u);
const first = (v) => (Array.isArray(v) ? v[0] : v) || null;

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

// Generic mapper for igdl-style results: array, { data: [...] }, or single object
function mapGeneric(d) {
  if (!d) return null;
  const list = Array.isArray(d) ? d : Array.isArray(d.data) ? d.data : [d.data || d];
  const items = list.filter(Boolean);
  if (!items.length) return null;

  let MP4 = null;
  let JPEG = null;
  for (const it of items) {
    const video = first(it.MP4 || it.mp4 || it.video || it.videoUrl);
    const image = first(it.JPEG || it.jpeg || it.image || it.imageUrl);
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
  };
}

// instagram-url-direct: { url_list, media_details: [{type,url}], post_info: {...} }
function mapDirect(r) {
  if (!r) return null;
  const media = Array.isArray(r.media_details) ? r.media_details : [];
  const vid = media.find((m) => m.type === 'video');
  const img = media.find((m) => m.type === 'image');
  const urls = Array.isArray(r.url_list) ? r.url_list : [];
  const MP4 = (vid && vid.url) || urls.find((u) => isVideoUrl(u)) || null;
  const JPEG = (img && img.url) || (vid && vid.thumbnail) || urls.find((u) => isImageUrl(u) && !isVideoUrl(u)) || null;
  const p = r.post_info || {};
  return {
    JPEG,
    MP4,
    likes: p.likes || null,
    comments: null,
    description: p.caption || null,
    profileName: p.owner_username || null,
    timeAgo: null,
  };
}

async function scrapeInstaSaveNet(url) {
  const resp = await axios.get('https://insta-save.net/content.php', {
    params: { url },
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://insta-save.net/' },
    timeout: 10000,
    validateStatus: null,
  });

  let j = resp.data;
  if (typeof j === 'string') {
    try {
      j = JSON.parse(j);
    } catch (e) {
      // usually a Cloudflare / HTML block page
      throw new Error(`HTTP ${resp.status}, non-JSON response: ${j.slice(0, 80).replace(/\s+/g, ' ')}`);
    }
  }
  if (!j || j.status !== 'ok' || !j.html) {
    throw new Error(`HTTP ${resp.status}, status=${j && j.status}, html=${j && j.html ? 'yes' : 'no'}`);
  }

  const $ = cheerio.load(j.html);
  const selectors = [
    '#download_content .col-md-4.position-relative',
    '#download_content .download',
    '.download_content .col-md-4',
  ];
  let el = null;
  for (const s of selectors) {
    const f = $(s).first();
    if (f.length) {
      el = f;
      break;
    }
  }

  let jpg = null, mp4 = null, description = null, profileName = null, likes = null, comments = null, timeAgo = null;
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
    mp4 = $('a[href*=".mp4"]').first().attr('href') || null;
    description = $('meta[name="description"]').attr('content') || null;
  }

  mp4 = absolutize(mp4);
  jpg = absolutize(jpg);
  if (mp4 && isImageUrl(mp4) && !isVideoUrl(mp4)) {
    if (!jpg) jpg = mp4;
    mp4 = null;
  }
  return { JPEG: jpg, MP4: mp4, likes, comments, description, profileName, timeAgo };
}

// Providers are tried in order until one returns media
const providers = [];
if (abMod && abMod.igdl) providers.push({ name: 'ab-downloader', run: async (u) => mapGeneric(await abMod.igdl(u)) });
if (btchMod && btchMod.igdl) providers.push({ name: 'btch-downloader', run: async (u) => mapGeneric(await btchMod.igdl(u)) });
if (directMod && directMod.instagramGetUrl)
  providers.push({ name: 'instagram-url-direct', run: async (u) => mapDirect(await directMod.instagramGetUrl(u)) });
providers.push({ name: 'insta-save.net', run: scrapeInstaSaveNet });

async function instaSave(url) {
  if (!url) throw new Error('missing url');

  const errors = [];
  for (const p of providers) {
    try {
      const r = await withTimeout(p.run(url), TIMEOUT, p.name);
      if (r && (r.MP4 || r.JPEG)) {
        console.log(`[instaSave] ${p.name} OK`);
        return r;
      }
      errors.push(`${p.name}: no media in result`);
    } catch (e) {
      errors.push(`${p.name}: ${(e && e.message) || e}`);
    }
  }

  // full details go to the server console; the user gets a short message
  console.error('[instaSave] all providers failed:\n - ' + errors.join('\n - '));
  throw new Error('all downloaders failed (see server logs)');
}

module.exports = instaSave;
