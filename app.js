require('dotenv').config();
const { Telegraf } = require('telegraf');
const axios = require('axios');

const instaSave = require('./instaSave'); // your scraper module

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error('Missing BOT_TOKEN in .env');
  process.exit(1);
}

// handlerTimeout: Infinity -> downloads/uploads can take longer than Telegraf's default 90s
const bot = new Telegraf(BOT_TOKEN, { handlerTimeout: Infinity });

const TELEGRAM_VIDEO_LIMIT = 50 * 1024 * 1024; // bot upload limit
const TELEGRAM_PHOTO_LIMIT = 10 * 1024 * 1024; // photos above this must be sent as document
const CAPTION_LIMIT = 1024; // Telegram caption max length

// Extract first Instagram URL and clean it
function extractUrl(text) {
  if (!text) return null;
  const urlRe = /https?:\/\/(?:www\.)?(?:instagram\.com|instagr\.am)\/[^\s]+/i;
  const match = text.match(urlRe);
  if (!match) return null;
  // strip query/hash and trailing punctuation like ) . , !
  return match[0].split(/[?#]/)[0].replace(/[)\].,!]+$/, '');
}

function truncate(str, max) {
  return str.length > max ? str.slice(0, max - 1) + '…' : str;
}

// Download to buffer with size guard. Returns { buffer, size } or { tooBig: true, size }
async function downloadToBuffer(url, maxSize = Infinity) {
  const resp = await axios.get(url, {
    responseType: 'stream',
    headers: { 'User-Agent': 'Mozilla/5.0' },
    validateStatus: null,
    timeout: 30000,
    maxRedirects: 5,
  });

  if (resp.status < 200 || resp.status >= 300) {
    resp.data.destroy(); // free the socket
    throw new Error(`download failed: ${resp.status}`);
  }

  const contentLength = parseInt(resp.headers['content-length'], 10);
  if (!Number.isNaN(contentLength) && contentLength > maxSize) {
    resp.data.destroy(); // FIX: stream was left open before
    return { tooBig: true, size: contentLength };
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };

    resp.data.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxSize) {
        resp.data.destroy();
        return done(resolve, { tooBig: true, size });
      }
      chunks.push(chunk);
    });
    resp.data.on('end', () => done(resolve, { buffer: Buffer.concat(chunks, size), size }));
    resp.data.on('error', (err) => done(reject, err));
    resp.data.on('close', () => done(reject, new Error('connection closed early')));
  });
}

bot.start((ctx) =>
  ctx.reply('Send me an Instagram post or reel link and I will try to download the video/image for you.')
);

bot.command('help', (ctx) =>
  ctx.reply('Send an Instagram URL (post/reel). I will download the media and send it if possible.')
);

bot.on('text', async (ctx) => {
  const url = extractUrl(ctx.message.text.trim());
  if (!url) return; // ignore non-links

  const user = ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name || 'user';

  try {
    await ctx.reply(`🔎 ${user}, fetching data for: ${url}`);

    const data = await instaSave(url);
    if (!data || typeof data !== 'object') {
      throw new Error('scraper returned no data');
    }

    const metaLines = [];
    if (data.profileName) metaLines.push(`Profile: ${data.profileName}`);
    if (data.description) metaLines.push(`Caption: ${data.description}`);
    if (data.likes) metaLines.push(`Likes: ${data.likes}`);
    if (data.comments) metaLines.push(`Comments: ${data.comments}`);
    if (data.timeAgo) metaLines.push(`Posted: ${data.timeAgo}`);
    const fullMeta = metaLines.join('\n');
    // FIX: Telegram rejects captions > 1024 chars
    const caption = fullMeta ? truncate(fullMeta, CAPTION_LIMIT) : undefined;

    if (data.MP4) {
      await ctx.reply('⬇️ Checking & downloading video...');
      const result = await downloadToBuffer(data.MP4, TELEGRAM_VIDEO_LIMIT);
      if (result.tooBig) {
        await ctx.reply(
          `⚠️ The video is too large (${(result.size / (1024 * 1024)).toFixed(1)} MB) for Telegram. Direct link:\n${data.MP4}`
        );
        return;
      }
      await ctx.replyWithVideo(
        { source: result.buffer, filename: 'video.mp4' },
        { caption, supports_streaming: true }
      );
      return;
    }

    if (data.JPEG) {
      await ctx.reply('⬇️ Checking & downloading image...');
      const result = await downloadToBuffer(data.JPEG, TELEGRAM_VIDEO_LIMIT);
      if (result.tooBig) {
        await ctx.reply(
          `⚠️ The image is too large (${(result.size / (1024 * 1024)).toFixed(1)} MB). Direct link:\n${data.JPEG}`
        );
        return;
      }
      // FIX: photos over 10 MB fail with sendPhoto -> send as document instead
      if (result.size > TELEGRAM_PHOTO_LIMIT) {
        await ctx.replyWithDocument({ source: result.buffer, filename: 'image.jpg' }, { caption });
      } else {
        await ctx.replyWithPhoto({ source: result.buffer }, { caption });
      }
      return;
    }

    await ctx.reply(
      `I couldn't find a direct media file. Here is the link and any metadata I found:\n${url}\n\n${
        fullMeta ? truncate(fullMeta, 3500) : 'No metadata found.'
      }`
    );
  } catch (err) {
    console.error('Handler error:', err);
    // FIX: don't let a failing reply in the catch block crash the handler
    try {
      await ctx.reply(
        `❌ Error: ${err.message || err}. If you keep getting errors, the scraper might be blocked or the post is private.`
      );
    } catch (e) {
      console.error('Failed to send error message:', e);
    }
  }
});

bot.catch((err, ctx) => {
  console.error(`Bot error for update ${ctx?.update?.update_id}:`, err);
});

// FIX: launch() returns a promise; catch startup errors (bad token, network, etc.)
bot
  .launch()
  .then(() => console.log('Bot stopped'))
  .catch((err) => {
    console.error('Failed to launch bot:', err);
    process.exit(1);
  });
console.log('Bot started');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
