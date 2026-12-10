/* Mini GameHub 对象存储层
 * 一个驱动接口，两种实现：
 *   - local：不启用（走原来的 uploads/ 磁盘逻辑，零依赖）
 *   - s3   ：兼容 AWS S3 / 阿里云 OSS / 腾讯云 COS / MinIO
 *
 * 对象命名约定：
 *   games/<gameId>/v<version>/<原始相对路径>   项目文件（index.html、js/game.js …）
 *   games/<gameId>/v<version>.zip             该版本的原始压缩包（下载用）
 *
 * 只导出少数几个异步函数，调用方不关心底层实现。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  CopyObjectCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

// ---------- 配置 ----------
const DRIVER = String(process.env.STORAGE_DRIVER || 'local').trim().toLowerCase();
const ENABLED = DRIVER === 's3';

const S3_ENDPOINT = String(process.env.S3_ENDPOINT || '').trim(); // MinIO / OSS / COS 私有端点
const S3_REGION = String(process.env.S3_REGION || 'us-east-1').trim();
const S3_BUCKET = String(process.env.S3_BUCKET || '').trim();
const S3_ACCESS_KEY = String(
  process.env.S3_ACCESS_KEY_ID || process.env.S3_ACCESS_KEY || ''
).trim();
const S3_SECRET_KEY = String(
  process.env.S3_SECRET_ACCESS_KEY || process.env.S3_SECRET_KEY || ''
).trim();
const S3_FORCE_PATH_STYLE =
  String(process.env.S3_FORCE_PATH_STYLE || (S3_ENDPOINT ? 'true' : 'false')).toLowerCase() !==
  'false';
const S3_PUBLIC_BASE = String(process.env.S3_PUBLIC_BASE_URL || '').replace(/\/+$/, ''); // CDN 域名
const S3_PRESIGN_EXPIRES = Math.min(
  Math.max(parseInt(process.env.S3_PRESIGN_EXPIRES, 10) || 3600, 60),
  7 * 24 * 3600
);
const S3_PREFIX = String(process.env.S3_KEY_PREFIX || 'games').replace(/^\/+|\/+$/g, '') || 'games';

// 常见服务商的端点模板，方便只填 region
function defaultEndpoint() {
  if (S3_ENDPOINT) return S3_ENDPOINT;
  const host = String(process.env.S3_PROVIDER || '').toLowerCase();
  if (host === 'oss') return `https://oss-${S3_REGION}.aliyuncs.com`;
  if (host === 'cos') return `https://cos.${S3_REGION}.myqcloud.com`;
  return `https://s3.${S3_REGION}.amazonaws.com`;
}

let client = null;
function s3() {
  if (!client) {
    client = new S3Client({
      region: S3_REGION,
      endpoint: defaultEndpoint(),
      forcePathStyle: S3_FORCE_PATH_STYLE,
      credentials: S3_ACCESS_KEY
        ? { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY }
        : undefined
    });
  }
  return client;
}

// ---------- key 规则 ----------
function gamePrefix(gameId) {
  return `${S3_PREFIX}/${gameId}`;
}
function versionPrefix(gameId, version) {
  return `${gamePrefix(gameId)}/v${version}`;
}
function fileKey(gameId, version, relPath) {
  const clean = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  return `${versionPrefix(gameId, version)}/${clean}`;
}
function zipKey(gameId, version) {
  return `${gamePrefix(gameId)}/v${version}.zip`;
}
// version.dir 里存的就是这个前缀，便于路由直接用
function prefixOfVersionDir(projectId, version) {
  return versionPrefix(projectId, version);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip'
};

function contentTypeOf(name) {
  return MIME[path.extname(String(name || '')).toLowerCase()] || 'application/octet-stream';
}

// ---------- 基础操作 ----------
async function putBuffer(key, buffer, options) {
  const opts = options || {};
  await s3().send(
    new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: key,
      Body: buffer,
      ContentType: opts.contentType || contentTypeOf(key),
      CacheControl: opts.cacheControl || undefined,
      Metadata: opts.metadata || undefined
    })
  );
  return key;
}

async function putText(key, text, options) {
  return putBuffer(key, Buffer.from(String(text), 'utf8'), options);
}

async function getBuffer(key) {
  const res = await s3().send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }));
  const chunks = [];
  for await (const chunk of res.Body) chunks.push(chunk);
  return {
    buffer: Buffer.concat(chunks),
    contentType: res.ContentType || contentTypeOf(key),
    contentLength: Number(res.ContentLength) || 0
  };
}

async function getText(key) {
  const res = await getBuffer(key);
  return res.buffer.toString('utf8');
}

async function getStream(key) {
  const res = await s3().send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }));
  return {
    stream: res.Body,
    contentType: res.ContentType || contentTypeOf(key),
    contentLength: Number(res.ContentLength) || 0
  };
}

async function head(key) {
  try {
    const res = await s3().send(new HeadObjectCommand({ Bucket: S3_BUCKET, Key: key }));
    return {
      exists: true,
      size: Number(res.ContentLength) || 0,
      contentType: res.ContentType || contentTypeOf(key)
    };
  } catch (e) {
    const code = e && (e.$metadata && e.$metadata.httpStatusCode);
    if (code === 404 || (e && (e.name === 'NotFound' || e.name === 'NoSuchKey'))) {
      return { exists: false, size: 0, contentType: '' };
    }
    throw e;
  }
}

async function remove(key) {
  await s3().send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: key }));
}

// 删除整个游戏（所有版本、zip、文件）
async function removeGame(gameId) {
  const prefix = gamePrefix(gameId) + '/';
  let token;
  do {
    const res = await s3().send(
      new ListObjectsV2Command({
        Bucket: S3_BUCKET,
        Prefix: prefix,
        ContinuationToken: token,
        MaxKeys: 1000
      })
    );
    const keys = (res.Contents || []).map((o) => o.Key);
    for (const k of keys) {
      // 串行删除，避免瞬时并发打爆限流
      // eslint-disable-next-line no-await-in-loop
      await remove(k);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return true;
}

async function listPrefix(prefix) {
  const out = [];
  let token;
  do {
    const res = await s3().send(
      new ListObjectsV2Command({
        Bucket: S3_BUCKET,
        Prefix: prefix,
        ContinuationToken: token,
        MaxKeys: 1000
      })
    );
    for (const o of res.Contents || []) {
      out.push({ key: o.Key, size: Number(o.Size) || 0 });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return out;
}

// 公共访问地址：优先 CDN 域名，其次路径风格 endpoint
function publicUrl(key) {
  const clean = String(key).replace(/^\/+/, '');
  if (S3_PUBLIC_BASE) return `${S3_PUBLIC_BASE}/${clean}`;
  const base = defaultEndpoint().replace(/\/+$/, '');
  if (S3_FORCE_PATH_STYLE) return `${base}/${S3_BUCKET}/${clean}`;
  return `${base.replace('://', `://${S3_BUCKET}.`)}/${clean}`;
}

async function signedUrl(key, expires) {
  return getSignedUrl(
    s3(),
    new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }),
    { expiresIn: expires || S3_PRESIGN_EXPIRES }
  );
}

// ---------- 目录推送 ----------
const SKIP_DIRS = new Set(['__MACOSX', 'node_modules', '.git']);
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db', '.gitkeep']);

function walkDir(root) {
  const files = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const abs = path.join(root, rel);
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(childRel);
      } else if (entry.isFile()) {
        if (SKIP_FILES.has(entry.name)) continue;
        if (entry.name.startsWith('.')) continue;
        const stat = fs.statSync(path.join(root, childRel));
        files.push({ path: childRel, size: stat.size, abs: path.join(root, childRel) });
      }
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

/**
 * 把一个目录里的文件全部推到对象存储
 * @returns {{prefix, manifest: Array<{path,size}>, size, fileCount}}
 */
async function putDirectory(prefix, absDir) {
  const files = walkDir(absDir);
  let size = 0;
  const manifest = [];
  for (const f of files) {
    const body = fs.readFileSync(f.abs);
    // eslint-disable-next-line no-await-in-loop
    await putBuffer(`${prefix}/${f.path}`, body, {
      contentType: contentTypeOf(f.path),
      cacheControl: 'public, max-age=300'
    });
    size += body.length;
    manifest.push({ path: f.path, size: body.length });
  }
  return { prefix, manifest, size, fileCount: files.length };
}

// 内存里的文件列表直接推（AI 生成、文件编辑用不到，但留着更通用）
async function putFiles(prefix, files) {
  let size = 0;
  const manifest = [];
  for (const f of files) {
    const body = Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content), 'utf8');
    // eslint-disable-next-line no-await-in-loop
    await putBuffer(`${prefix}/${f.path}`, body, {
      contentType: contentTypeOf(f.path),
      cacheControl: 'public, max-age=300'
    });
    size += body.length;
    manifest.push({ path: f.path, size: body.length });
  }
  return { prefix, manifest, size, fileCount: files.length };
}

async function copy(fromKey, toKey) {
  await s3().send(
    new CopyObjectCommand({
      Bucket: S3_BUCKET,
      Key: toKey,
      CopySource: `/${S3_BUCKET}/${encodeURIComponent(fromKey).replace(/%2F/g, '/')}`
    })
  );
}

function config() {
  return {
    driver: ENABLED ? 's3' : 'local',
    bucket: S3_BUCKET,
    region: S3_REGION,
    endpoint: ENABLED ? defaultEndpoint() : '',
    publicBase: S3_PUBLIC_BASE,
    pathStyle: S3_FORCE_PATH_STYLE,
    prefix: S3_PREFIX
  };
}

// 启动自检：配置了 s3 但缺关键项就直接报错，别等用户上传时才炸
function assertReady() {
  if (!ENABLED) return;
  const missing = [];
  if (!S3_BUCKET) missing.push('S3_BUCKET');
  if (!S3_ACCESS_KEY) missing.push('S3_ACCESS_KEY_ID');
  if (!S3_SECRET_KEY) missing.push('S3_SECRET_ACCESS_KEY');
  if (missing.length) {
    throw new Error(`STORAGE_DRIVER=s3 但缺少配置：${missing.join(', ')}`);
  }
}

module.exports = {
  enabled: ENABLED,
  driver: DRIVER,
  assertReady,
  config,
  // key
  gamePrefix,
  versionPrefix,
  prefixOfVersionDir,
  fileKey,
  zipKey,
  contentTypeOf,
  // object ops
  putBuffer,
  putText,
  putDirectory,
  putFiles,
  getBuffer,
  getText,
  getStream,
  head,
  remove,
  removeGame,
  listPrefix,
  copy,
  publicUrl,
  signedUrl,
  // helpers
  hashOf: (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)
};
