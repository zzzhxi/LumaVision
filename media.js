const max={count:12,image:20*1024**2,video:100*1024**2,total:200*1024**2};
const allowed=new Set(['image/jpeg','image/png','image/webp','image/gif','video/mp4','video/webm']);
const escape=value=>String(value||'').replace(/[&<>"']/g,s=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[s]));
export const formatSize=bytes=>bytes>=1024**2?`${(bytes/1024**2).toFixed(1)} MB`:`${Math.ceil(bytes/1024)} KB`;

export function createUploader(host,initial=[],{icon}={}){
  const svgIcon=typeof icon==='function'?icon:name=>name==='upload'
    ?'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m-5 5 5-5 5 5M4 17v3h16v-3"/></svg>'
    :'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5m6-6-6 6 6 6"/></svg>';
  let entries=initial.map(media=>({...media,url:media.file?URL.createObjectURL(media.file):media.url})),locked=false,selecting=false,disposed=false;
  const entryNodes=new WeakMap();
  const reduceMotion=matchMedia('(prefers-reduced-motion: reduce)');
  const mobileMotion=matchMedia('(max-width:650px)');
  const EASE_MOVE='cubic-bezier(.4,0,.2,1)';
  host.innerHTML=`<div class="upload-label"><span>生成的图片 / 视频 <span class="optional">可选</span></span><span id="upload-count"></span></div><div class="drop-zone"><input id="media-input" class="media-input" type="file" multiple accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm" aria-label="上传图片或视频"><span class="upload-symbol" aria-hidden="true">${svgIcon('upload')}</span><strong>把作品拖到这里，或点击上传</strong><span>支持一次选择多张图片，也可以添加视频</span><small>最多 12 个 · 图片 20 MB / 个 · 视频 100 MB / 个 · 合计 200 MB</small></div><p class="upload-error" role="alert" hidden></p><div class="attachment-list"></div><p class="upload-hint">第一项用作封面。支持 JPEG、PNG、WebP、GIF、MP4、WebM。</p>`;
  const input=host.querySelector('input'),list=host.querySelector('.attachment-list'),error=host.querySelector('.upload-error'),zone=host.querySelector('.drop-zone');
  function message(text){error.textContent=text;error.hidden=!text;}
  function createAttachmentNode(media){
    const el=document.createElement('div');
    el.className='attachment';
    el.innerHTML=`<div class="attachment-preview">${media.type==='video'?`<video src="${escape(media.url)}#t=0.1" muted playsinline preload="metadata"></video><span class="attachment-video">视频</span>`:`<img src="${escape(media.url)}" alt="">`}</div><div class="attachment-info"><span title="${escape(media.name)}">${escape(media.name)}</span><small>${formatSize(media.size)}</small></div><div class="attachment-actions"><button type="button" data-cover="0">设为封面</button><button type="button" data-left="0">${svgIcon('arrow-left')}</button><button type="button" data-remove="0">移除</button></div>`;
    return el;
  }
  function updateAttachmentNode(el,media,i){
    const preview=el.querySelector('.attachment-preview');
    const img=preview.querySelector('img');
    if(img)img.alt=`附件 ${i+1}：${media.name}`;
    let badge=preview.querySelector('.cover-label');
    if(i===0&&!badge){badge=document.createElement('span');badge.className='cover-label';badge.textContent='封面';preview.append(badge);}
    else if(i!==0&&badge){badge.remove();}
    const coverBtn=el.querySelector('[data-cover]');
    const leftBtn=el.querySelector('[data-left]');
    const removeBtn=el.querySelector('[data-remove]');
    coverBtn.dataset.cover=String(i);coverBtn.setAttribute('aria-label',`将第 ${i+1} 项设为封面`);
    leftBtn.dataset.left=String(i);leftBtn.setAttribute('aria-label',`将第 ${i+1} 项前移`);
    removeBtn.dataset.remove=String(i);removeBtn.setAttribute('aria-label',`移除第 ${i+1} 个附件`);
    coverBtn.disabled=locked||selecting||i===0;
    leftBtn.disabled=locked||selecting||i===0;
    removeBtn.disabled=locked||selecting;
  }
  function render({ animate = false, promotedEntry = null } = {}){
    host.querySelector('#upload-count').textContent=`${entries.length} / 12 · ${formatSize(entries.reduce((n,m)=>n+m.size,0))}`;
    const firstRects=new Map();
    if(animate){
      for(const child of list.children){
        const rect=child.getBoundingClientRect();
        if(rect.width>0&&rect.height>0)firstRects.set(child,rect);
        child.getAnimations?.().forEach(a=>a.cancel());
        child.classList.remove('is-moving');
      }
    }
    const activeNodes=new Set();
    const addedNodes=[];
    const ordered=entries.map((media,i)=>{
      let node=entryNodes.get(media);
      if(!node){
        node=createAttachmentNode(media);
        entryNodes.set(media,node);
        if(animate)addedNodes.push(node);
      }
      updateAttachmentNode(node,media,i);
      activeNodes.add(node);
      return node;
    });
    for(const child of [...list.children]){
      if(!activeNodes.has(child))child.remove();
    }
    let anchor=list.firstChild;
    for(const node of ordered){
      if(node===anchor){anchor=anchor.nextSibling;continue;}
      list.insertBefore(node,anchor);
    }
    input.disabled=locked||selecting;zone.classList.toggle('is-busy',selecting);
    if(!animate)return;
    const duration=reduceMotion.matches?150:(mobileMotion.matches?320:240);
    if(!reduceMotion.matches){
      for(const node of ordered){
        const first=firstRects.get(node);
        if(!first)continue;
        const last=node.getBoundingClientRect();
        const dx=first.left-last.left, dy=first.top-last.top;
        if(Math.abs(dx)<1&&Math.abs(dy)<1)continue;
        const promoted=promotedEntry&&entryNodes.get(promotedEntry)===node;
        if(promoted)node.classList.add('is-moving');
        const crossRow=Math.abs(dx)>last.width*0.6&&Math.abs(dy)>last.height*0.6&&!promoted;
        const anim=crossRow
          ?node.animate([{opacity:0,transform:`translateX(${dx>0?18:-18}px)`},{opacity:1,transform:'none'}],{duration,easing:EASE_MOVE})
          :node.animate([{transform:`translate(${dx}px, ${dy}px)`},{transform:'none'}],{duration,easing:EASE_MOVE});
        anim.onfinish=()=>node.classList.remove('is-moving');
        anim.oncancel=()=>node.classList.remove('is-moving');
      }
    }
    addedNodes.forEach((node,idx)=>{
      node.animate(
        reduceMotion.matches?[{opacity:0},{opacity:1}]:[{opacity:0,transform:'scale(.94)'},{opacity:1,transform:'none'}],
        {duration,delay:reduceMotion.matches?0:Math.min(idx,4)*25,easing:'cubic-bezier(.32,.72,0,1)',fill:'backwards'}
      );
    });
  }
  async function add(files){
    if(locked||selecting||disposed)return;const incoming=[...files];if(!incoming.length)return;
    selecting=true;render();message('');
    const problems=[];
    for(const file of incoming){
      if(entries.length>=max.count){problems.push('每件作品最多 12 个附件。');break;}
      if(!allowed.has(file.type)){problems.push(`${file.name}：格式不支持。`);continue;}
      const type=file.type.startsWith('image/')?'image':'video';
      if(!file.size||file.size>max[type]){problems.push(`${file.name}：${type==='image'?'图片需为 1 字节至 20 MB':'视频需为 1 字节至 100 MB'}。`);continue;}
      if(entries.reduce((n,m)=>n+m.size,0)+file.size>max.total){problems.push('附件总大小不能超过 200 MB。');continue;}
      const url=URL.createObjectURL(file);
      try{
        if(type==='image'){const image=new Image();image.src=url;await image.decode();}
        else if(!document.createElement('video').canPlayType(file.type)){throw new Error('unsupported');}
        if(disposed){URL.revokeObjectURL(url);break;}
        entries.push({file,url,type,name:file.name,size:file.size,mime:file.type});
      }catch{URL.revokeObjectURL(url);problems.push(`${file.name}：无法读取，请选择有效且浏览器支持的媒体文件。`);}
    }
    selecting=false;if(disposed)return;input.value='';render({animate:true});message(problems.join(' '));
  }
  input.addEventListener('change',()=>add(input.files));
  zone.addEventListener('dragover',event=>{event.preventDefault();if(!locked)zone.classList.add('drag-over');});
  zone.addEventListener('dragleave',()=>zone.classList.remove('drag-over'));
  zone.addEventListener('drop',event=>{event.preventDefault();zone.classList.remove('drag-over');add(event.dataTransfer.files);});
  list.addEventListener('click',event=>{
    const button=event.target.closest('button');if(!button||locked||selecting)return;
    let promotedEntry=null;
    if(button.hasAttribute('data-remove')){const [item]=entries.splice(Number(button.dataset.remove),1);if(item.file)URL.revokeObjectURL(item.url);}
    if(button.hasAttribute('data-cover')){const [item]=entries.splice(Number(button.dataset.cover),1);entries.unshift(item);promotedEntry=item;}
    if(button.hasAttribute('data-left')){const index=Number(button.dataset.left);promotedEntry=entries[index];[entries[index-1],entries[index]]=[entries[index],entries[index-1]];}
    render({animate:true,promotedEntry});message('');
  });
  render();
  return {
    get entries(){return entries;},get busy(){return selecting;},
    setDisabled(value){locked=value;render();},
    // File objects stay in memory only. They are never put in localStorage.
    snapshot(){return entries.map(({url,...entry})=>entry.file?{...entry,url:null}:{...entry,url});},
    dispose(){disposed=true;entries.forEach(entry=>{if(entry.file)URL.revokeObjectURL(entry.url);});},
    build(){const files=[],manifest=entries.map(entry=>entry.file?{file:files.push(entry.file)-1}:{existing:entry.id});return {files,manifest};}
  };
}

export function publishWork(metadata,files,onProgress){
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest(),form=new FormData();
    form.append('metadata',JSON.stringify(metadata));files.forEach(file=>form.append('files',file,file.name));
    xhr.open('POST','/api/works');xhr.timeout=300000;
    xhr.upload.onprogress=event=>{if(event.lengthComputable)onProgress(Math.round(event.loaded/event.total*100));};
    xhr.onload=()=>{let result;try{result=JSON.parse(xhr.responseText);}catch{reject(new Error('服务器返回异常，请保留当前内容后重试。'));return;}
      if(xhr.status>=200&&xhr.status<300&&result.work)resolve(result.work);else reject(new Error(result.error||'上传未完成，请重试。'));};
    xhr.onerror=()=>reject(new Error('连接中断。文件仍保留在编辑器中，请重试。'));
    xhr.ontimeout=()=>reject(new Error('上传超时。文件仍保留在编辑器中，请重试。'));
    xhr.send(form);
  });
}
