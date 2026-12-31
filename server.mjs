import { createServer } from 'node:http';
import { stat, readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createBrotliCompress, createGzip, brotliCompress, gzip, constants as zlibConstants } from 'node:zlib';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve, extname, isAbsolute, sep, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStore, HttpError, limits } from './storage.mjs';
import { createGenerationStore, generatedMediaExtension } from './generations.mjs';
import { createGenerationService } from './generation-service.mjs';
import { createVideoGeneration } from './video-generation.mjs';
import { createApiAccess } from './api-access.mjs';
import { createGenerationScheduler } from './generation-scheduler.mjs';
import { createGenerationSources, maxReferenceLimit } from './generation-sources.mjs';
import { createMuseChat } from './muse-chat.mjs';
import { createMuseProtocolEngine } from './muse-protocol-driver.mjs';
import { serveMuseChat } from './muse-chat-routes.mjs';
import { queryWorks, workCard } from './work-query.mjs';
import { readMultipart } from './multipart.mjs';
import { createDerivatives } from './derivatives.mjs';
import { emailDeliveryMode, sendAuthCode as sendConfiguredAuthCode } from './email.mjs';
import { loadMailConfig } from './mail-config.mjs';
import { createAuthStore, SESSION_COOKIE, SESSION_TTL } from './auth.mjs';

const root=resolve(import.meta.dirname);
const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.jpg':'image/jpeg','.webp':'image/webp','.png':'image/png','.gif':'image/gif','.mp4':'video/mp4','.webm':'video/webm'};
const publicFiles=new Set(['/index.html','/styles.css','/uploads.css','/auth.css','/muse-chat.css','/auth-ui.js','/app.js','/studio.js','/generation-ui.js','/muse-chat-ui.js','/drafts.js','/media.js','/data.js','/email-domains.js','/social-platforms.js','/favicon.svg']);
const compressibleType=/^(?:text\/|application\/(?:javascript|json)|image\/svg\+xml)/;
const generatedThumbnailPath=new RegExp('^/generation-thumbnails/([0-9a-f-]{36}\\.(?:'+generatedMediaExtension+'))/(320|640|1280)\\.jpg$');
// 只按客户端明确声明的编码压缩，q=0 视为不支持。
function acceptedEncoding(req){
  const header=String(req?.headers?.['accept-encoding']||'');
  if(!header)return null;
  const weights=new Map();
  for(const part of header.split(',')){
    const [name,...params]=part.trim().split(';');
    const key=name.trim().toLowerCase();
    if(!key)continue;
    let quality=1;
    for(const param of params){
      const [k,v]=param.split('=').map(part=>part.trim().toLowerCase());
      if(k==='q')quality=Number(v)||0;
    }
    weights.set(key,quality);
  }
  const br=weights.get('br')??0,gzip=weights.get('gzip')??0;
  if(br>0&&br>=gzip)return 'br';
  if(gzip>0)return 'gzip';
  return null;
}
const brotliAsync=promisify(brotliCompress);
const gzipAsync=promisify(gzip);
const staticCache=new Map();
function compressorFor(encoding){
  return encoding==='br'
    ? createBrotliCompress({params:{[zlibConstants.BROTLI_PARAM_QUALITY]:4}})
    : createGzip({level:5});
}
async function cachedPublicPayload(file,size,mtimeMs,encoding){
  let entry=staticCache.get(file);
  if(!entry||entry.size!==size||entry.mtimeMs!==mtimeMs){
    const raw=await readFile(file);
    entry={size,mtimeMs,raw,br:null,gzip:null};
    staticCache.set(file,entry);
  }
  if(!encoding)return entry.raw;
  if(encoding==='br'){
    if(!entry.br)entry.br=await brotliAsync(entry.raw,{params:{[zlibConstants.BROTLI_PARAM_QUALITY]:5}});
    return entry.br;
  }
  if(!entry.gzip)entry.gzip=await gzipAsync(entry.raw,{level:6});
  return entry.gzip;
}
const json=(res,status,body)=>{
  const payload=JSON.stringify(body);
  const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Vary':'Accept-Encoding'};
  const encoding=payload.length>=1024?acceptedEncoding(res.req):null;
  if(encoding){
    headers['Content-Encoding']=encoding;
    res.writeHead(status,headers);
    const compressor=compressorFor(encoding);
    compressor.on('error',()=>res.destroy());
    res.on('close',()=>compressor.destroy());
    compressor.end(payload);
    compressor.pipe(res);
    return;
  }
  res.writeHead(status,{...headers,'Content-Length':Buffer.byteLength(payload)});
  res.end(payload);
};
async function body(req,max){
  if(Number(req.headers['content-length'])>max)throw new HttpError(413,'上传内容过大。');
  const chunks=[];let size=0;
  for await(const chunk of req){size+=chunk.length;if(size>max)throw new HttpError(413,'上传内容过大。');chunks.push(chunk);}
  return Buffer.concat(chunks);
}
async function readJson(req,max=4096){
  const bytes=await body(req,max);
  try{
    const parsed=JSON.parse(bytes.toString());
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('not an object');
    return parsed;
  }catch{throw new HttpError(400,'请求格式不正确。');}
}
function cookieValue(req,name){
  const header=req.headers.cookie;if(!header)return null;
  for(const part of header.split(';')){
    const index=part.indexOf('=');if(index<0)continue;
    if(part.slice(0,index).trim()===name)return part.slice(index+1).trim();
  }
  return null;
}
async function serveFile(req,res,file,size,mtimeMs,{cacheInMemory=false,mime:explicitMime,openStream=options=>createReadStream(file,options)}={}){
  const mime=explicitMime||types[extname(file)]||'application/octet-stream';
  const headers={'Content-Type':mime,'Accept-Ranges':'bytes','Cache-Control':res.getHeader('Cache-Control')||'no-cache','X-Content-Type-Options':'nosniff'};
  const compressible=compressibleType.test(mime);
  if(compressible)headers['Vary']='Accept-Encoding';
  let rangeHeader=req.headers.range;
  const encoding=!rangeHeader&&compressible&&size>=1024?acceptedEncoding(req):null;
  if(mtimeMs!==undefined&&!String(headers['Cache-Control']).includes('no-store')){
    headers.ETag=encoding?`"${size.toString(16)}-${mtimeMs.toString(16)}-${encoding}"`:`"${size.toString(16)}-${mtimeMs.toString(16)}"`;
    headers['Last-Modified']=new Date(mtimeMs).toUTCString();
    const matches=req.headers['if-none-match']?.split(',').map(value=>value.trim()).some(value=>value==='*'||value.replace(/^W\//,'')===headers.ETag);
    const since=!req.headers['if-none-match']&&req.headers['if-modified-since']&&Date.parse(req.headers['if-modified-since'])>=Math.floor(mtimeMs/1000)*1000;
    if(matches||since){res.writeHead(304,headers);res.end();return;}
    if(req.headers['if-range']&&req.headers['if-range']!==headers.ETag&&!(Date.parse(req.headers['if-range'])>=Math.floor(mtimeMs/1000)*1000))rangeHeader=undefined;
  }
  let start=0,end=size-1,status=200;
  if(rangeHeader){
    const match=/^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if(!match||(!match[1]&&!match[2])){res.writeHead(416,{'Content-Range':`bytes */${size}`});res.end();return;}
    if(!match[1])start=Math.max(0,size-Number(match[2]));
    else{start=Number(match[1]);if(match[2])end=Math.min(end,Number(match[2]));}
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=size||end<start){res.writeHead(416,{'Content-Range':`bytes */${size}`});res.end();return;}
    status=206;headers['Content-Range']=`bytes ${start}-${end}/${size}`;
  }
  if(cacheInMemory&&status===200&&mtimeMs!==undefined){
    const payload=await cachedPublicPayload(file,size,mtimeMs,encoding);
    if(encoding)headers['Content-Encoding']=encoding;
    headers['Content-Length']=payload.length;
    res.writeHead(status,headers);
    res.end(req.method==='HEAD'?undefined:payload);
    return;
  }
  if(encoding){
    headers['Content-Encoding']=encoding;
    res.writeHead(status,headers);
    if(req.method==='HEAD'){res.end();return;}
    const stream=openStream(),compressor=compressorFor(encoding);
    stream.on('error',()=>res.destroy());
    compressor.on('error',()=>res.destroy());
    res.on('close',()=>{stream.destroy();compressor.destroy();});
    stream.pipe(compressor).pipe(res);
    return;
  }
  headers['Content-Length']=Math.max(0,end-start+1);res.writeHead(status,headers);
  if(req.method==='HEAD'||!size){res.end();return;}
  const stream=openStream({start,end});stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());stream.pipe(res);
}
async function recoverQuotaCategory(storageRoot, { kind, jobId, userId }) {
  if (!/^(generation|video)-[0-9a-f-]{36}$/.test(jobId)) return;
  const directories = kind === 'video' ? ['video-jobs'] : ['image-tasks', 'generations', 'image-jobs'];
  for (const directory of directories) {
    let task;
    try { task = JSON.parse(await readFile(join(storageRoot, directory, jobId + '.json'), 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (task.id === jobId && (task.authorId ?? task.author?.id) === userId) {
      const model = task.record?.model ?? task.model;
      if (model) return model;
    }
  }
}

export async function createApp({storageRoot=resolve(root,'data'),publicOrigin,sendAuthCode,ffmpeg,generationFetch,generationTimeoutMs,imagePollMs,videoFetch,videoPollMs,videoWaitMs,museChatDriver,museDriverMode,museProtocolUrl=process.env.LUMA_MUSE_PROTOCOL_URL,museProtocolToken=process.env.LUMA_MUSE_PROTOCOL_TOKEN||process.env.MUSE_PROTOCOL_TOKEN,museSessionFetch,museProxyOptions,museEngineOptions,captchaFactory,authClock,registrationEmailDomains}={}){
  let publicSite;
  if(publicOrigin!==undefined&&URL.canParse(publicOrigin))publicSite=new URL(publicOrigin);
  if(publicOrigin!==undefined&&(!publicSite||publicSite.protocol!=='https:'||
    (publicOrigin!==publicSite.origin&&publicOrigin!==publicSite.origin+'/'))){
    throw new Error('LUMA_PUBLIC_ORIGIN 必须是完整的 HTTPS 来源，不含路径、查询或片段。');
  }
  const mailOptions={allowDemo:!publicSite};
  function sameOrigin(req){
    const origin=req.headers.origin;
    if(req.headers['sec-fetch-site']==='cross-site'||(origin!==undefined&&
      (publicSite?origin!==publicSite.origin:!URL.canParse(origin)||new URL(origin).host!==req.headers.host))){
      throw new HttpError(403,'请从本网站发起上传。');
    }
  }
  const sessionCookie=(token,maxAgeSeconds)=>`${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${publicSite?'; Secure':''}`;
  if (museDriverMode !== undefined && museDriverMode !== 'protocol') {
    throw new Error('无效的 museDriverMode，Muse 仅支持 protocol。');
  }
  const resolvedMuseDriver = museChatDriver ?? createMuseProtocolEngine(storageRoot, {
    baseUrl: museProtocolUrl,
    token: museProtocolToken,
    allowUnconfigured: true,
    ...museEngineOptions
  });
  const store=createStore(storageRoot);
  const auth=createAuthStore(storageRoot,{
    sendCode:sendAuthCode??(input=>sendConfiguredAuthCode(input,mailOptions)),
    captchaFactory,clock:authClock,registrationEmailDomains,seedFirstAdmin:!publicSite
  });
  const generations=createGenerationStore(storageRoot);
  const isActiveUser=async id=>{const user=await auth.userById(id);return user&&!user.disabledAt&&!user.deletedAt?user:null;};
  const scheduler=createGenerationScheduler(storageRoot);
  const sources=createGenerationSources(storageRoot);
  const access=createApiAccess(storageRoot,{
    isActiveUser,
    recoverCategory: job => recoverQuotaCategory(storageRoot, job),
    categories: async manage => (await sources.all()).flatMap(source => source.models
      .filter(model => manage || (source.enabled && model.enabled))
      .map(model => ({ kind: source.kind, category: model.category })))
  });
  const generationService=createGenerationService(storageRoot,generations,{fetchImpl:generationFetch,timeoutMs:generationTimeoutMs,pollMs:imagePollMs,access,scheduler,sources});
  const videos=createVideoGeneration(storageRoot,generations,{fetchImpl:videoFetch,pollMs:videoPollMs,waitMs:videoWaitMs,access,scheduler,sources});
  const museChat=createMuseChat(storageRoot,{generations,scheduler,isActiveUser,driver:resolvedMuseDriver,sessionFetch:museSessionFetch,proxyOptions:museProxyOptions});
  const derivatives=createDerivatives(storageRoot,{ffmpeg});
  let activeUploads=0,uploadBytes=0;
  await Promise.all([store.ready,auth.ready,generations.ready,derivatives.ready,sources.ready,generationService.ready,videos.ready,access.ready,scheduler.ready,museChat.ready]);
  for (const job of await access.pending()) {
    const directory = job.kind === 'video' ? join(storageRoot, 'video-jobs') : join(storageRoot, 'image-tasks');
    const imageJob = join(storageRoot, 'image-jobs', job.jobId + '.json');
    const exists = await readFile(join(directory, job.jobId + '.json')).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; });
    const legacyImage = job.kind === 'image' && await readFile(imageJob).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; });
    if (!exists && !legacyImage) await access.release(job.userId, job.kind, job.jobId);
  }
  const assert=(condition,message,status=400)=>{if(!condition)throw new HttpError(status,message);};
  const sessionUser=async req=>auth.sessionUser(cookieValue(req,SESSION_COOKIE));
  async function withAuthors(works){
    const profiles=await auth.profilesByIds([...new Set(works.map(work=>work.authorId).filter(Boolean))]);
    const enabled=await derivatives.ready;
    return works.map(({historyMediaIds,approvedMediaIds,privateMediaIds,draftMediaIds,...work})=>{
      const profile=profiles.get(work.authorId)||null;
      return {...work,author:profile?.deleted?'已注销用户':work.author,media:work.media.map(media=>({...media,...(enabled?{thumbnailUrl:`/thumbnails/${media.id}/640.jpg`,thumbnailSmall:`/thumbnails/${media.id}/320.jpg`,thumbnailLarge:`/thumbnails/${media.id}/1280.jpg`}:{})})),authorProfile:profile};
    });
  }
  async function listResponse(req,works,extra={},collectionIds){
    const params=new URL(req.url,'http://localhost').searchParams;
    if(!collectionIds&&!params.has('limit')&&!params.has('cursor')&&!params.has('cards'))return {works:await withAuthors(works),...extra};
    const result=queryWorks(works,params,collectionIds);
    return {...result,works:await withAuthors(result.works.map(workCard)),...extra};
  }
  const requireUser=async req=>{
    const user=await sessionUser(req);
    if(!user)throw new HttpError(401,'请先登录。');
    return user;
  };
  const requireAdmin=async req=>{
    const user=await requireUser(req);
    assert(user.role==='admin','仅管理员可以访问管理后台。',403);
    return user;
  };
  const writeAsAdmin=(actor,operation)=>auth.withAuthLock(async()=>{
    await auth.assertActiveAdmin(actor.id);
    return operation();
  });
  const metrics=()=>({uploads:{active:activeUploads,reservedBytes:uploadBytes},storage:store.metrics(),derivatives:derivatives.metrics(),memory:process.memoryUsage()});
  // 作者本人可管理；无归属的历史作品保持原有本地行为，仅限登录用户。
  async function requireWorkOwner(req,id){
    const user=await requireUser(req);
    const work=await store.get(id);
    assert(work,'作品不存在。',404);
    const author=work.authorId?await auth.userById(work.authorId):null,authorDeleted=Boolean(author?.deletedAt);
    assert(work.status!=='withdrawn'||work.authorId===user.id||(user.role==='admin'&&authorDeleted),'下架作品仅创作者本人可以操作。',403);
    assert(!work.authorId||work.authorId===user.id||user.role==='admin','只能管理自己发布的作品。',403);
    return {user,work,authorDeleted};
  }
  const server=createServer(async(req,res)=>{
    try{
      const host=req.headers.host||'';
      if(publicSite?host.toLowerCase()!==publicSite.host:!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)){
        throw new HttpError(403,publicSite?'请使用站点配置的域名访问。':'只允许从本机访问。');
      }
      let path;try{path=decodeURIComponent(new URL(req.url,'http://localhost').pathname);}catch{throw new HttpError(400,'请求路径不正确。');}
      if(path.startsWith('/api/muse-chat')||path.startsWith('/api/admin/muse-chat')){
        await serveMuseChat(req,res,{
          path,museChat,scheduler,auth,requireUser,requireAdmin,sameOrigin,readJson,sendJson:json,serveFile,
          withUploadSlot:async(reserved,fn)=>{
            if(activeUploads>=2||uploadBytes+reserved>256*1024**2){res.setHeader('Retry-After','2');throw new HttpError(503,'上传繁忙，请稍后重试。');}
            activeUploads++;uploadBytes+=reserved;
            try{return await fn();}
            finally{activeUploads--;uploadBytes-=reserved;}
          }
        });return;
      }
      if(path==='/api/access'&&req.method==='GET'){
        const user=await requireUser(req);json(res,200,await access.status(user.id));return;
      }
      if(path==='/api/admin/access/defaults'&&req.method==='GET'){
        const actor=await requireAdmin(req);json(res,200,await access.settings(actor.id));return;
      }
      if(path==='/api/admin/access/defaults'&&req.method==='PUT'){
        sameOrigin(req);const actor=await requireAdmin(req);const input=await readJson(req,256*1024);
        await auth.assertActiveAdmin(actor.id);
        json(res,200,await auth.withAuthLock(()=>access.saveDefaults(actor.id,input)));return;
      }
      if(path==='/api/admin/generation-scheduler'&&req.method==='GET'){
        await requireAdmin(req);json(res,200,scheduler.settings());return;
      }
      if(path==='/api/admin/generation-scheduler'&&req.method==='PUT'){
        sameOrigin(req);const actor=await requireAdmin(req);json(res,200,await scheduler.save(await readJson(req),actor.id,id=>auth.assertActiveAdmin(id)));return;
      }
      if(path==='/api/admin/access'&&req.method==='GET'){
        await requireAdmin(req);
        const pending=(await access.pending()).map(job=>generationService.canReconcile(job.jobId)?{...job,canReconcile:true}:job);
        json(res,200,{pending});return;
      }
      if(path==='/api/admin/access/reconcile-image'&&req.method==='POST'){
        sameOrigin(req);
        const actor=await requireAdmin(req),{jobId,userId,note,confirmed}=await readJson(req);
        assert(typeof jobId==='string'&&/^generation-[0-9a-f-]{36}$/.test(jobId)&&typeof userId==='string'&&/^user-[0-9a-f-]{36}$/.test(userId),'任务编号不正确。');
        assert(confirmed===true&&typeof note==='string'&&note.trim()&&note.length<=200,'请确认任务已结束，并填写 200 字以内的核对依据。');
        const result=await auth.withAuthLock(async()=>{
          await auth.assertActiveAdmin(actor.id);
          return generationService.reconcile(jobId,userId,actor.id,note.trim());
        });
        json(res,200,result);return;
      }
      if(path==='/api/admin/access/release'&&req.method==='POST'){
        sameOrigin(req);const actor=await requireAdmin(req);const input=await readJson(req);
        assert(/^user-[0-9a-f-]{36}$/.test(input.userId||'')&&typeof input.jobId==='string','待对账任务不正确。');
        json(res,200,await auth.withAuthLock(async()=>{
          await auth.assertActiveAdmin(actor.id);
          const job=await access.lookupJob(input.userId,input.jobId);
          assert(job&&job.status==='pending','待对账任务不存在。',404);
          if(job.kind==='video'){
            const saved=await readFile(join(storageRoot,'video-jobs',job.jobId+'.json'),'utf8').then(text=>JSON.parse(text),error=>{if(error.code==='ENOENT')return null;throw error;});
            assert(['failed','submission_unknown','deleted'].includes(saved?.status),'任务仍在处理中，不能释放预占。',409);
          }else{
            const ordinary=await readFile(join(storageRoot,'image-jobs',job.jobId+'.json'),'utf8').then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
            assert(!ordinary,'普通生图结果待确认，请先核对生成记录，不能直接释放预占。',409);
            const task=await readFile(join(storageRoot,'image-tasks',job.jobId+'.json'),'utf8').then(text=>JSON.parse(text),error=>{if(error.code==='ENOENT')return null;throw error;});
            assert(task?.status==='failed'&&!(await generations.get(job.jobId)),'生图任务仍在处理中或结果待确认，不能释放预占。',409);
          }
          return access.release(input.userId,job.kind,input.jobId);
        }));return;
      }
      const adminAccess=/^\/api\/admin\/access\/(user-[0-9a-f-]{36})$/.exec(path);
      if(adminAccess&&req.method==='GET'){
        await requireAdmin(req);json(res,200,await access.status(adminAccess[1],{manage:true}));return;
      }
      if(adminAccess&&req.method==='PUT'){
        sameOrigin(req);const actor=await requireAdmin(req);const input=await readJson(req,256*1024);
        await auth.assertActiveAdmin(actor.id);
        json(res,200,await auth.withAuthLock(()=>access.setLimits(actor.id,adminAccess[1],input)));return;
      }
      if(adminAccess&&req.method==='DELETE'){
        sameOrigin(req);const actor=await requireAdmin(req);
        const {expectedRevision}=Number(req.headers['content-length'])||req.headers['transfer-encoding']?await readJson(req):{};
        await auth.assertActiveAdmin(actor.id);
        json(res,200,await auth.withAuthLock(()=>access.resetLimits(actor.id,adminAccess[1],{manage:true,expectedRevision})));return;
      }
      // ---- 账号与个人资料 ----
      if(path==='/api/admin/generation-sources'&&req.method==='GET'){
        await requireAdmin(req);
        const kind=new URL(req.url,'http://localhost').searchParams.get('kind');
        assert(!kind||kind==='image'||kind==='video','来源类型不正确。');
        json(res,200,{sources:await sources.admin(kind||undefined)});return;
      }
      if(path==='/api/admin/generation-sources'&&req.method==='POST'){
        sameOrigin(req);const actor=await requireAdmin(req),input=await readJson(req,65536);
        json(res,201,{source:await writeAsAdmin(actor,()=>sources.save(input))});return;
      }
      const generationSource=/^\/api\/admin\/generation-sources\/([0-9a-f-]{36})$/.exec(path);
      if(generationSource&&req.method==='PUT'){
        sameOrigin(req);const actor=await requireAdmin(req),input=await readJson(req,65536);
        json(res,200,{source:await writeAsAdmin(actor,()=>sources.save(input,generationSource[1]))});return;
      }
      if(generationSource&&req.method==='DELETE'){
        sameOrigin(req);const actor=await requireAdmin(req),input=await readJson(req,4096);
        assert(input.confirm===true,'删除来源需要二次确认。');
        const deleted=await writeAsAdmin(actor,async()=>{
          const source=await sources.get(generationSource[1]);
          assert(source,'生成来源不存在。',404);
          if(source.kind==='image')await generationService.removeSource(source.id);
          else await videos.removeSource(source.id);
          return source.id;
        });
        json(res,200,{deleted});return;
      }
      if(path==='/api/admin/generation-source-test'&&req.method==='POST'){
        sameOrigin(req);const actor=await requireAdmin(req),input=await readJson(req,65536);
        await auth.assertActiveAdmin(actor.id);
        assert(input.kind==='image'||input.kind==='video','来源类型不正确。');
        json(res,200,input.kind==='image'?await generationService.testSource(input):await videos.testSource(input));return;
      }
      if(path==='/api/admin/generation-config'&&req.method==='GET'){
        await requireAdmin(req);json(res,200,await generationService.settings(true));return;
      }
      if(path==='/api/admin/generation-config'&&req.method==='PUT'){
        sameOrigin(req);const actor=await requireAdmin(req),input=await readJson(req,32768);
        json(res,200,await writeAsAdmin(actor,()=>generationService.save(input)));return;
      }
      if(path==='/api/admin/generation-models'&&req.method==='POST'){
        sameOrigin(req);const actor=await requireAdmin(req),input=await readJson(req,32768);
        await auth.assertActiveAdmin(actor.id);
        json(res,200,await generationService.models(input));return;
      }
      if(path==='/api/video-jobs'&&req.method==='GET'){
        const user=await requireUser(req);
        const page=new URL(req.url,'http://localhost').searchParams.get('historyPage');
        if(page===null){json(res,200,{jobs:videos.list(user.id)});return;}
        assert(/^[1-9]\d*$/.test(page)&&Number.isSafeInteger(Number(page)),'视频任务历史页码不正确。');
        json(res,200,videos.listPage(user.id,Number(page)));return;
      }
      const videoJob=/^\/api\/video-jobs\/(video-[0-9a-f-]{36})$/.exec(path);
      if(videoJob&&req.method==='GET'){
        const user=await requireUser(req);json(res,200,{job:videos.get(videoJob[1],user.id)});return;
      }
      if(videoJob&&req.method==='DELETE'){
        sameOrigin(req);const user=await requireUser(req);
        json(res,200,await videos.remove(videoJob[1],user.id));return;
      }
      if(path==='/api/video-jobs'&&req.method==='POST'){
        sameOrigin(req);await requireUser(req);
        const maximum=29*1024**2,reserved=Number(req.headers['content-length'])||maximum;
        assert(reserved<=maximum,'视频参考图内容过大。',413);
        assert(activeUploads<2&&uploadBytes+reserved<=256*1024**2,'上传繁忙，请稍后重试。',503);
        activeUploads++;uploadBytes+=reserved;
        let upload;
        try{
          upload=await readMultipart(req,{maxBytes:maximum,maxFiles:maxReferenceLimit});
          const user=await requireUser(req);
          const job=await videos.submit(upload.metadata,upload.files,user);
          json(res,202,{job});return;
        }finally{activeUploads--;uploadBytes-=reserved;await upload?.cleanup();}
      }
      if(path==='/api/generation/config'&&req.method==='GET'){
        const user=await requireUser(req),[image,video]=await Promise.all([generationService.catalogue(),videos.catalogue()]);
        json(res,200,{...image,videoAvailable:video.available,videoModels:video.models,videoDefaultModel:video.defaultModel,quota:await access.status(user.id)});return;
      }
      // 画廊筛选标签只展示后台已配置的模型分类（含启用 Muse 对话时的 Muse Image / Muse Video）。
      if(path==='/api/generation/categories'&&req.method==='GET'){
        const [image,video]=await Promise.all([generationService.catalogue(),videos.catalogue()]);
        const collect=list=>[...new Set(list.map(model=>String(model.category||'').trim()).filter(Boolean))];
        const configuredOnly=new URL(req.url,'http://localhost').searchParams.get('scope')==='configured';
        const museEnabled=!configuredOnly&&museChat.getConfig().enabled;
        const imageCategories=collect(image.models||[]);
        const videoCategories=collect(video.models||[]);
        if(museEnabled){
          if(!imageCategories.includes('Muse Image'))imageCategories.push('Muse Image');
          if(!videoCategories.includes('Muse Video'))videoCategories.push('Muse Video');
        }
        json(res,200,{image:imageCategories,video:videoCategories});return;
      }
      const generationTask=/^\/api\/generation-tasks\/([0-9a-f-]{36})$/.exec(path);
      if(generationTask&&req.method==='GET'){
        const user=await requireUser(req),result=await generationService.taskStatus(generationTask[1],user);
        json(res,result.job&&result.job.status!=='failed'?202:200,result);return;
      }
      if(path==='/api/generations'&&req.method==='POST'){
        sameOrigin(req);const user=await requireUser(req);
        assert(req.headers['content-type']?.startsWith('multipart/form-data;'),'请使用文件上传表单。',415);
        const reserved=Number(req.headers['content-length'])||limits.total+1024**2;
        assert(reserved<=limits.total+1024**2,'参考图内容过大。',413);
        assert(activeUploads<2&&uploadBytes+reserved<=256*1024**2,'上传繁忙，请稍后重试。',503);
        activeUploads++;uploadBytes+=reserved;
        let upload,released=false;
        try{
          upload=await readMultipart(req,{maxFiles:maxReferenceLimit});
          activeUploads--;uploadBytes-=reserved;released=true;
          const result=await generationService.generate(upload.metadata,upload.files,user);
          json(res,result.job?202:200,result);return;
        }finally{try{await upload?.cleanup();}finally{if(!released){activeUploads--;uploadBytes-=reserved;}}}
      }
      if(path==='/api/admin/metrics'&&req.method==='GET'){await requireAdmin(req);json(res,200,metrics());return;}
      if(path==='/api/admin/users'&&req.method==='GET'){
        await requireAdmin(req);
        const params=new URL(req.url,'http://localhost').searchParams,stats=await store.statsByAuthor();
        const result=await auth.listUsersForAdmin({
          q:params.get('q')||'',role:params.get('role')||'all',status:params.get('status')||'all',
          creatorStatus:params.get('creatorStatus')||'all',kind:params.get('kind')||'all',
          page:params.get('page')||1,limit:params.get('limit')||20
        });
        result.users=result.users.map(user=>({...user,works:stats.get(user.id)||{total:0,published:0,pending:0,draft:0,rejected:0,withdrawn:0,deleted:0}}));
        json(res,200,result);return;
      }
      const adminUserAction=/^\/api\/admin\/users\/(user-[0-9a-f-]{36})$/.exec(path);
      if(adminUserAction&&req.method==='PATCH'){
        sameOrigin(req);const actor=await requireAdmin(req),input=await readJson(req,8192);
        json(res,200,{user:await auth.adminUpdateUser(actor.id,adminUserAction[1],input)});return;
      }
      if(adminUserAction&&req.method==='DELETE'){
        sameOrigin(req);const actor=await requireAdmin(req),input=await readJson(req,8192);
        const user=await auth.adminDeleteUser(actor.id,adminUserAction[1],{confirmEmail:input.confirmEmail});
        // The account cannot be deleted twice. Retry only its private cleanup after transient file locks.
        const cleanup=()=>museChat.skills.deleteUserSkills(adminUserAction[1]);
        await cleanup().catch(async error=>{
          if(!['EBUSY','EPERM','ENOTEMPTY'].includes(error.code))throw error;
          await delay(400);
          await cleanup();
        }).catch(error=>console.error('注销用户技能清理失败',error.code||error.name));
        json(res,200,{user});return;
      }
      if(path==='/api/auth/me'&&req.method==='GET'){
        const user=await sessionUser(req);
        json(res,200,{user:user?auth.publicUser(user):null,emailDelivery:emailDeliveryMode(mailOptions)});return;
      }
      if(path==='/api/auth/captcha'&&req.method==='GET'){
        json(res,200,await auth.createCaptcha());return;
      }
      if(path==='/api/auth/code'&&req.method==='POST'){
        sameOrigin(req);
        const input=await readJson(req);
        json(res,200,await auth.requestCode(input.email,{purpose:'register',requireNew:true}));return;
      }
      if(path==='/api/auth/password/reset/code'&&req.method==='POST'){
        sameOrigin(req);
        const input=await readJson(req);
        json(res,200,await auth.requestCode(input.email,{purpose:'reset',requireExisting:true}));return;
      }
      if(path==='/api/auth/password/code'&&req.method==='POST'){
        sameOrigin(req);const user=await requireUser(req);
        json(res,200,await auth.requestCode(user.email,{purpose:'password',requireExisting:true}));return;
      }
      if(path==='/api/auth/login'&&req.method==='POST'){
        sameOrigin(req);const input=await readJson(req);
        const user=await auth.loginWithPassword(input.email,input.password);
        const {token}=await auth.createSession(user.id);
        res.setHeader('Set-Cookie',sessionCookie(token,SESSION_TTL/1000));
        json(res,200,{user:auth.publicUser(user)});return;
      }
      if(path==='/api/auth/register'&&req.method==='POST'){
        sameOrigin(req);const input=await readJson(req);
        const {email,code,challengeId,password,captchaId,captcha}=input;
        const user=await auth.register({email,code,challengeId,password,captchaId,captcha});
        const {token}=await auth.createSession(user.id);
        res.setHeader('Set-Cookie',sessionCookie(token,SESSION_TTL/1000));
        json(res,200,{user:auth.publicUser(user)});return;
      }
      if(path==='/api/auth/password/reset'&&req.method==='POST'){
        sameOrigin(req);const input=await readJson(req);
        const {email,code,challengeId,password}=input;
        await auth.resetPassword({email,code,challengeId,password});
        json(res,200,{ok:true});return;
      }
      if(path==='/api/user/password'&&req.method==='POST'){
        sameOrigin(req);const user=await requireUser(req);
        const {code,challengeId,password}=await readJson(req);
        const updated=await auth.changePassword(user.id,{code,challengeId,password,keepToken:cookieValue(req,SESSION_COOKIE)});
        json(res,200,{ok:true,user:auth.publicUser(updated)});return;
      }
      if(path==='/api/user/onboarding'&&req.method==='PATCH'){
        sameOrigin(req);const user=await requireUser(req);
        const updated=await auth.completeOnboarding(user.id,await readJson(req));
        json(res,200,{user:auth.publicUser(updated)});return;
      }
      if(path==='/api/auth/logout'&&req.method==='POST'){
        sameOrigin(req);
        await auth.destroySession(cookieValue(req,SESSION_COOKIE));
        res.setHeader('Set-Cookie',sessionCookie('',0));
        json(res,200,{ok:true});return;
      }
      if(path==='/api/user/profile'&&req.method==='PATCH'){
        sameOrigin(req);const user=await requireUser(req);
        const input=await readJson(req);
        // 社交主页是创作者的展示材料，仅审核通过的创作者（或管理员）可维护。
        if(input.social!==undefined&&(user.creatorStatus||'none')!=='approved'&&user.role!=='admin')throw new HttpError(403,'成为创作者后才能维护社交主页。');
        const updated=await auth.updateProfile(user.id,{nickname:input.nickname,social:input.social});
        json(res,200,{user:auth.publicUser(updated)});return;
      }
      if(path==='/api/user/creator-application'&&req.method==='POST'){
        sameOrigin(req);const user=await requireUser(req);
        const input=await readJson(req);
        const updated=await auth.requestCreator(user.id,{social:input.social});
        json(res,200,{user:auth.publicUser(updated)});return;
      }
      if(path==='/api/user/works'&&req.method==='GET'){
        const user=await requireUser(req);
        json(res,200,await listResponse(req,await store.listByAuthor(user.id,{includeUnowned:true})));return;
      }
      if(path==='/api/user/generations'&&req.method==='GET'){
        const user=await requireUser(req);
        const enabled=await derivatives.ready;
        const records=await generations.listByAuthor(user.id);
        json(res,200,{generations:records.map(record=>({...record,media:record.media.map(media=>({...media,...(enabled?{thumbnailUrl:`/generation-thumbnails/${media.id}/640.jpg`,thumbnailSmall:`/generation-thumbnails/${media.id}/320.jpg`,thumbnailLarge:`/generation-thumbnails/${media.id}/1280.jpg`}:{})}))}))});return;
      }
      const generationRecord=/^\/api\/generations\/(generation-[0-9a-f-]{36})$/.exec(path);
      if(generationRecord&&req.method==='DELETE'){
        sameOrigin(req);const user=await requireUser(req);
        const removed=await generations.remove(generationRecord[1],user.id,async record=>{
          const submitted=(await store.listByAuthor(user.id)).some(work=>work.generationId===record.id);
          assert(!submitted,'这条生成记录已用于投稿，请先在「我的作品」中下架并删除对应作品。',409);
        });
        await Promise.all(removed.media.map(media=>derivatives.remove(media.id)));
        json(res,200,{deleted:removed.id});return;
      }
      const userPage=/^\/api\/users\/(user-[0-9a-f-]{36})\/works$/.exec(path);
      if(userPage&&req.method==='GET'){
        const target=await auth.userById(userPage[1]);
        if(!target)throw new HttpError(404,'用户不存在。');
        const works=(await store.listByAuthor(target.id)).filter(work=>(work.status||'published')==='published');
        json(res,200,await listResponse(req,works,{user:auth.profileUser(target)}));return;
      }
      // ---- 作品审核（管理员） ----
      if(path==='/api/admin/works'&&req.method==='GET'){
        await requireAdmin(req);
        const status=new URL(req.url,'http://localhost').searchParams.get('status')||'pending';
        json(res,200,await listResponse(req,await store.listByStatus(status)));return;
      }
      const reviewAction=/^\/api\/admin\/works\/(work-[0-9a-f-]{36})\/review$/.exec(path);
      if(reviewAction&&req.method==='POST'){
        sameOrigin(req);const actor=await requireAdmin(req);
        const input=await readJson(req);
        const work=await store.review(reviewAction[1],{decision:input.decision,note:input.note,expectedRevision:input.expectedRevision,verifyActor:()=>auth.assertActiveAdmin(actor.id)});
        json(res,200,{work:(await withAuthors([work]))[0]});return;
      }
      // ---- 创作者申请审核（管理员） ----
      if(path==='/api/admin/creators'&&req.method==='GET'){
        await requireAdmin(req);
        const status=new URL(req.url,'http://localhost').searchParams.get('status')||'pending';
        json(res,200,{users:await auth.listCreators(status)});return;
      }
      const creatorReviewAction=/^\/api\/admin\/creators\/(user-[0-9a-f-]{36})\/review$/.exec(path);
      if(creatorReviewAction&&req.method==='POST'){
        sameOrigin(req);const actor=await requireAdmin(req);
        const input=await readJson(req);
        const user=await auth.reviewCreator(creatorReviewAction[1],{decision:input.decision,note:input.note,actorId:actor.id});
        json(res,200,{user:auth.publicUser(user)});return;
      }
      // ---- 作品 ----
      if(path==='/api/works/collections'&&req.method==='POST'){
        sameOrigin(req);
        const {ids}=await readJson(req,2*1024**2);
        assert(Array.isArray(ids)&&ids.every(id=>typeof id==='string'&&/^work-[0-9a-f-]{36}$/.test(id)),'收藏作品编号不正确。');
        json(res,200,await listResponse(req,await store.list(),{limits},ids));return;
      }
      if(path==='/api/works'&&req.method==='GET'){json(res,200,await listResponse(req,await store.list(),{limits}));return;}
      const detail=/^\/api\/works\/(work-[0-9a-f-]{36})$/.exec(path);
      if(detail&&req.method==='GET'){
        const work=await store.get(detail[1]);
        assert(work&&!work.deletedAt,'作品不存在。',404);
        if((work.status||'published')!=='published'){
          const user=await sessionUser(req);
          assert(user&&(work.authorId===user.id||user.role==='admin'),'作品不存在。',404);
        }
        json(res,200,{work:(await withAuthors([work]))[0]});return;
      }
      if(path==='/api/works'&&req.method==='POST'){
        sameOrigin(req);const user=await requireUser(req);
        if(!req.headers['content-type']?.startsWith('multipart/form-data;'))throw new HttpError(415,'请使用文件上传表单。');
        const reserved=Number(req.headers['content-length'])||limits.total+1024**2;
        assert(reserved<=limits.total+1024**2,'上传内容过大。',413);
        if(activeUploads>=2||uploadBytes+reserved>256*1024**2){res.setHeader('Retry-After','2');throw new HttpError(503,'上传繁忙，请稍后重试。');}
        activeUploads++;uploadBytes+=reserved;
        let upload;
        try{
        upload=await readMultipart(req);
        const {metadata,files}=upload;
        const existing=await store.get(metadata?.id);
        assert(existing?.status!=='withdrawn'||existing.authorId===user.id,'下架作品仅创作者本人可以操作。',403);
        if(existing?.authorId&&existing.authorId!==user.id&&user.role!=='admin')throw new HttpError(403,'只能修改自己发布的作品。');
        // 新发布需要创作者身份（编辑已有作品仅要求作者本人）。
        if((!existing||existing.status==='draft')&&(user.creatorStatus||'none')!=='approved'&&user.role!=='admin')throw new HttpError(403,'发布作品需要创作者身份，请在个人资料页申请认证。');
        const saveWork=generation=>store.save(metadata,files,{id:user.id,nickname:user.nickname,generation});
        let work;
        if(metadata?.generationId){
          work=await generations.withRecord(metadata.generationId,async record=>{
            assert(record&&record.authorId===user.id,'只能投稿本人在创作台生成的结果。',403);
            assert(!existing||existing.generationId===record.id,'已有作品不能改为其他生成结果。',409);
            const indexes=[],usedOutputs=new Set();
            assert(Array.isArray(metadata.media),'附件信息不正确。');
            for(const item of metadata.media){
              const output=record.media.find(media=>media.id===item?.existing);
              if(!output)continue;
              assert(!usedOutputs.has(output.id),'生成结果不能重复投稿到同一作品。');usedOutputs.add(output.id);
              const index=files.length;files.push(await generations.outputFile(output));indexes.push(index);
              item.file=index;delete item.existing;
            }
            assert(indexes.length>0||existing?.generationMediaIds?.some(id=>metadata.media.some(item=>item?.existing===id)),'投稿需要保留创作台生成的结果。');
            if(record.type==='video')metadata.model=record.model;
            return saveWork({id:record.id,indexes,modelId:record.modelId});
          });
        }else if(existing?.generationId&&Array.isArray(metadata?.media)&&
          existing.generationMediaIds?.some(id=>metadata.media.some(item=>item?.existing===id))){
          const record=await generations.get(existing.generationId);
          if(record?.type==='video')metadata.model=record.model;
        }
        if(!work)work=await saveWork(null);
        json(res,200,{work:(await withAuthors([work]))[0]});return;
        }finally{activeUploads--;uploadBytes-=reserved;await upload?.cleanup();}
      }
      const withdrawAction=/^\/api\/works\/(work-[0-9a-f-]{36})\/withdraw$/.exec(path);
      if(withdrawAction&&req.method==='POST'){
        sameOrigin(req);const {user}=await requireWorkOwner(req,withdrawAction[1]);
        const input=await readJson(req);
        const work=await store.withdraw(withdrawAction[1],input.revision,user.id,{note:input.note,requireNote:user.role==='admin'});
        json(res,200,{work:(await withAuthors([work]))[0]});return;
      }
      const workAction=/^\/api\/works\/(work-[0-9a-f-]{36})(\/restore)?$/.exec(path);
      if(workAction&&((!workAction[2]&&req.method==='DELETE')||(workAction[2]&&req.method==='POST'))){
        sameOrigin(req);const {user,work,authorDeleted}=await requireWorkOwner(req,workAction[1]);
        let input;try{input=JSON.parse((await body(req,1024)).toString());}catch(error){if(error instanceof HttpError)throw error;throw new HttpError(400,'请求格式不正确。');}
        if(!input||typeof input!=='object'||Array.isArray(input))throw new HttpError(400,'请求格式不正确。');
        const change=()=>store.setDeleted(work.id,!workAction[2],input.revision,user.id,{allowDeletedAuthor:user.role==='admin'&&authorDeleted});
        const updated=workAction[2]&&work.generationId
          ? await generations.withRecord(work.generationId,record=>{
            assert(record&&record.authorId===work.authorId,'原生成记录已删除，无法恢复该投稿。',409);
            return change();
          })
          : await change();
        json(res,200,{work:(await withAuthors([updated]))[0]});return;
      }
      if(!['GET','HEAD'].includes(req.method))throw new HttpError(405,'不支持此请求方式。');
      const generatedThumbnail=generatedThumbnailPath.exec(path);
      if(generatedThumbnail){
        const media=await generations.media(generatedThumbnail[1]),user=await sessionUser(req);
        assert(user&&user.id===media.authorId,'生成媒体不存在。',404);res.setHeader('Cache-Control','private, no-store');
        const file=await derivatives.file(media,generatedThumbnail[1],Number(generatedThumbnail[2]));
        serveFile(req,res,file.path,file.size);return;
      }
      const thumbnail=/^\/thumbnails\/([0-9a-f-]{36}\.(?:jpg|png|webp|gif|mp4|webm))\/(320|640|1280)\.jpg$/.exec(path);
      if(thumbnail){
        const media=await store.media(thumbnail[1]);
        if(media.private){const user=await sessionUser(req);assert(user&&(!media.privateOwnerIds.length||media.privateOwnerIds.includes(user.id)||user.role==='admin'),'附件不存在。',404);res.setHeader('Cache-Control','private, no-store');}
        const file=await derivatives.file(media,thumbnail[1],Number(thumbnail[2]));
        // Visibility may change during decoding; validate it again before serving any bytes or 304.
        const latest=await store.media(thumbnail[1]);
        if(latest.private){const user=await sessionUser(req);assert(user&&(!latest.privateOwnerIds.length||latest.privateOwnerIds.includes(user.id)||user.role==='admin'),'附件不存在。',404);res.setHeader('Cache-Control','private, no-store');}
        serveFile(req,res,file.path,file.size,file.mtimeMs);return;
      }
      if(path.startsWith('/generation-media/')){
        const media=await generations.media(path.slice('/generation-media/'.length)),user=await sessionUser(req);
        assert(user&&user.id===media.authorId,'生成媒体不存在。',404);
        res.setHeader('Cache-Control','private, no-store');serveFile(req,res,media.path,media.size);return;
      }
      if(path.startsWith('/media/')){
        const media=await store.media(path.slice(7));
        if(media.private){
          const user=await sessionUser(req);
          assert(user&&(!media.privateOwnerIds.length||media.privateOwnerIds.includes(user.id)||user.role==='admin'),'附件不存在。',404);
          res.setHeader('Cache-Control','private, no-store');
        }
        serveFile(req,res,media.path,media.size,media.mtimeMs);return;
      }
      if(path==='/')path='/index.html';
      const file=resolve(root,'.'+path);
      if(!file.startsWith(root+sep)||(!publicFiles.has(path)&&!/^\/assets\/[\w-]+\.(jpg|png|webp|svg)$/.test(path)))throw new HttpError(404,'Not found');
      // 示例素材内容固定，可以短期缓存；前端脚本与样式保持 no-cache，避免部署后前后端不一致。
      if(path.startsWith('/assets/'))res.setHeader('Cache-Control','public, max-age=604800');
      const info=await stat(file);if(!info.isFile())throw new HttpError(404,'Not found');await serveFile(req,res,file,info.size,info.mtimeMs,{cacheInMemory:publicFiles.has(path)});
    }catch(error){
      if(res.headersSent||res.destroyed){res.destroy();return;}
      const status=error.status||(error.code==='ENOENT'?404:['EMFILE','ENFILE','EIO','EBUSY'].includes(error.code)?503:500);
      if(status===503)res.setHeader('Retry-After','2');
      if(status===500)console.error('Request failed:',req.method,req.url,error.stack||error.message);
      const clientMessage=error instanceof HttpError
        ? error.message
        : status===500
          ? '保存失败，请检查磁盘空间后重试。'
          : status===503
            ? '存储暂时不可用，请稍后重试。'
            : status===404
              ? '资源不存在。'
              : '请求处理失败，请稍后重试。';
      json(res,status,{error:clientMessage,...(error instanceof HttpError&&typeof error.code==='string'?{code:error.code}:{})});
    }
  });
  server.requestTimeout=300000;
  let museClosePromise=null;
  server.on('listening',()=>{videos.start();void generationService.start();museChat.start();});
  server.on('close',()=>{museClosePromise=museChat.close();generationService.close();videos.close();store.close();generations.close();derivatives.close();});
  return {server,store,auth,generations,metrics,museChat,access,scheduler,closeMuse:()=>museClosePromise||museChat.close()};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const publicOrigin=process.env.LUMA_PUBLIC_ORIGIN,storageRoot=process.env.LUMA_STORAGE_ROOT;
  if((publicOrigin!==undefined||storageRoot!==undefined)&&!isAbsolute(storageRoot||'')){
    throw new Error('LUMA_STORAGE_ROOT 必须是绝对路径；启用公网模式时必须单独配置。');
  }
  if(publicOrigin===undefined)await loadMailConfig(resolve(root,'mail.local.json'));
  const {server,closeMuse}=await createApp({publicOrigin,storageRoot});
  let exiting=false;
  for(const sig of ['SIGTERM','SIGINT']){
    process.on(sig,()=>{
      if(exiting)return;
      exiting=true;
      server.close(()=>{
        void Promise.race([
          closeMuse().catch(()=>{}),
          new Promise(done=>setTimeout(done,5000).unref())
        ]).finally(()=>process.exit(0));
      });
    });
  }
  server.listen(5173,'127.0.0.1',()=>console.log('LumaVision: '+(publicOrigin??'http://localhost:5173')));
}
