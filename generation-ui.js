const sourcesPath = '/api/admin/generation-sources';
const sourceTestPath = '/api/admin/generation-source-test';
const accessPath = '/api/access';
const adminAccessPath = '/api/admin/access';
const schedulerPath = '/api/admin/generation-scheduler';
const accessRecordPageSize = 5;
const accessPageSizes = [5, 10, 20];
const imageRatios = {
  '1:1': [1024, 1024, '正方形'],
  '9:16': [864, 1536, '竖图'],
  '3:4': [768, 1024, '竖图'],
  '4:3': [1024, 768, '横图'],
  '16:9': [1536, 864, '横图']
};
const appPath = new URL('./', import.meta.url).pathname;

export function createGenerationUI({ request, session, escape, toast, confirmAction, completed, videoAccepted, login, icon, onSourcesChanged }) {
  const svgIcon = typeof icon === 'function' ? icon : name => name === 'chevron-down'
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';
  const dialog = document.querySelector('#generation-settings');
  const running = new Set();
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const mobileMotion = matchMedia('(max-width:650px)');
  const EASE_CONT = 'cubic-bezier(.32, .72, 0, 1)';
  const EASE_OUT = 'cubic-bezier(.22, 1, .36, 1)';
  const motionDur = mobileMs => reduceMotion.matches ? 150 : (mobileMotion.matches ? mobileMs : Math.round(mobileMs * 0.67));
  let refreshCreator;
  let configCache = { epoch: -1, data: null, promise: null };
  let sourcesCache = { epoch: -1, data: null, promise: null };
  const invalidateConfig = () => { configCache = { epoch: -1, data: null, promise: null }; };
  const invalidateSources = () => { sourcesCache = { epoch: -1, data: null, promise: null }; };
  async function fetchConfig({ force = false } = {}) {
    const { user, epoch } = session();
    if (!user) return null;
    if (!force && configCache.epoch === epoch && configCache.data) return configCache.data;
    if (!force && configCache.epoch === epoch && configCache.promise) return configCache.promise;
    const promise = request('/api/generation/config').then(data => {
      if (session().epoch === epoch && configCache.promise === promise) configCache = { epoch, data, promise: null };
      return data;
    }).catch(err => {
      if (configCache.promise === promise) configCache.promise = null;
      throw err;
    });
    configCache = { epoch, data: force ? configCache.data : null, promise };
    return promise;
  }
  async function fetchSources({ force = false } = {}) {
    const { user, epoch } = session();
    if (user?.role !== 'admin') return null;
    if (!force && sourcesCache.epoch === epoch && sourcesCache.data) return sourcesCache.data;
    if (!force && sourcesCache.epoch === epoch && sourcesCache.promise) return sourcesCache.promise;
    const promise = request(sourcesPath).then(data => {
      const list = data.sources;
      if (session().epoch === epoch && sourcesCache.promise === promise) sourcesCache = { epoch, data: list, promise: null };
      return list;
    }).catch(err => {
      if (sourcesCache.promise === promise) sourcesCache.promise = null;
      throw err;
    });
    sourcesCache = { epoch, data: force ? sourcesCache.data : null, promise };
    return promise;
  }
  const prefetchConfig = () => { void fetchConfig().catch(() => {}); };
  const prefetchSources = () => { void fetchSources().catch(() => {}); };
  dialog.addEventListener('close', () => {
    dialog.classList.remove('closing', 'detail-morphing', 'continuity-dialog', 'is-js-dialog');
    if (!dialog.open) dialog.replaceChildren();
  });

  function accessJobList(jobs, empty, canRelease = false, { compact = false, offset = 0 } = {}) {
    if (!jobs.length) return `<p class="generation-help">${empty}</p>`;
    const rows = jobs.map((job, index) => {
      const globalIndex = offset + index;
      const label = job.kind === 'video' ? '视频' : '生图';
      const unit = job.kind === 'video' ? '次' : '张';
      const status = job.status === 'pending' ? `预占 ${escape(job.amount)} ${unit}`
        : job.status === 'released' ? `已释放 ${escape(job.amount)} ${unit}` : `已用 ${escape(job.actual)} ${unit}`;
      return `<li><div>
        <div class="access-job-main"><strong>${label} · ${escape(job.category || '历史任务')} · ${status}</strong></div>
        ${canRelease ? `<span>用户 ID <code>${escape(job.userId)}</code></span>` : ''}
        <span class="access-job-id"${canRelease ? ` id="access-job-${globalIndex}"` : ''}>任务 ID <code>${escape(job.jobId)}</code> <span class="access-job-date">${escape(job.acceptedDate)}</span></span>
      </div>${canRelease ? `<button type="button" class="button soft" data-release-index="${globalIndex}" aria-describedby="access-job-${globalIndex}">${job.canReconcile ? '核对生图结果' : '释放预占'}</button>` : ''}</li>`;
    }).join('');
    return `<ul class="access-jobs${compact ? ' compact' : ''}">${rows}</ul>`;
  }

  // 待结算任务、最近记录与待对账预占共用同一套分页与每页条数控制。
  function attachPagedJobList(host, { empty, canRelease = false, compact = false, collapsible = false, label }) {
    let jobs = [];
    let page = 1;
    let pageSize = accessRecordPageSize;
    let expanded = !collapsible;

    const render = () => {
      if (!jobs.length) {
        host.innerHTML = `<p class="generation-help">${empty}</p>`;
        return;
      }
      if (collapsible && !expanded) {
        host.innerHTML = `<button type="button" class="button soft access-more" data-access-more aria-expanded="false">查看${label}（${jobs.length} 条）</button>`;
        return;
      }
      const totalPages = Math.max(1, Math.ceil(jobs.length / pageSize));
      page = Math.min(Math.max(1, page), totalPages);
      const start = (page - 1) * pageSize;
      const slice = jobs.slice(start, start + pageSize);
      const showControls = jobs.length > accessPageSizes[0] || pageSize !== accessPageSizes[0];
      const sizeOptions = accessPageSizes.map(size => `<option value="${size}"${size === pageSize ? ' selected' : ''}>${size} 条</option>`).join('');
      const pager = showControls ? `<div class="access-pager" role="group" aria-label="${label}分页">
        <label class="access-page-size">每页显示<select data-access-page-size aria-label="${label}每页条数">${sizeOptions}</select></label>
        ${totalPages > 1 ? `<button type="button" class="button soft access-more" data-access-page="-1"${page <= 1 ? ' disabled' : ''}>上一页</button>
        <span>第 ${page} / ${totalPages} 页（共 ${jobs.length} 条）</span>
        <button type="button" class="button soft access-more" data-access-page="1"${page >= totalPages ? ' disabled' : ''}>下一页</button>` : `<span>共 ${jobs.length} 条</span>`}
      </div>` : '';
      const toggle = collapsible ? '<button type="button" class="button soft access-more" data-access-more aria-expanded="true">收起最近记录</button>' : '';
      const controls = pager || toggle ? `<div class="access-records-controls">${pager}${toggle}</div>` : '';
      host.innerHTML = `${accessJobList(slice, empty, canRelease, { compact, offset: start })}${controls}`;
    };

    host.addEventListener('click', event => {
      const more = event.target.closest('[data-access-more]');
      if (more && collapsible) {
        expanded = !expanded;
        if (!expanded) page = 1;
        render();
        host.querySelector('[data-access-more]')?.focus();
        return;
      }
      const pageButton = event.target.closest('[data-access-page]');
      if (!pageButton || pageButton.disabled) return;
      const delta = Number(pageButton.dataset.accessPage);
      const totalPages = Math.max(1, Math.ceil(jobs.length / pageSize));
      const nextPage = Math.min(Math.max(1, page + delta), totalPages);
      if (nextPage === page) return;
      page = nextPage;
      render();
      const same = host.querySelector(`[data-access-page="${delta}"]`);
      const other = host.querySelector(`[data-access-page="${-delta}"]`);
      const focusTarget = (same && !same.disabled && same) || (other && !other.disabled && other) || host.querySelector('[data-access-more]');
      focusTarget?.focus();
    });

    host.addEventListener('change', event => {
      const select = event.target.closest('[data-access-page-size]');
      if (!select) return;
      const nextSize = Number(select.value);
      if (!accessPageSizes.includes(nextSize) || nextSize === pageSize) return;
      pageSize = nextSize;
      page = 1;
      render();
      host.querySelector('[data-access-page-size]')?.focus();
    });

    return {
      getJobs: () => jobs,
      setJobs(nextJobs) {
        jobs = Array.isArray(nextJobs) ? nextJobs : [];
        render();
      }
    };
  }

  function openAccess({ manage = false } = {}) {
    const { user, epoch } = session();
    if (!user) { toast('登录后可查看每日额度。'); return; }
    if (dialog.open) return;
    dialog.innerHTML = `<div class="mini-form generation-form access-panel">
      <button type="button" class="icon-button close" data-close="generation-settings" aria-label="关闭每日额度"${manage && user.role === 'admin' ? '' : ' autofocus'}>${svgIcon('x')}</button>
      <h2 id="generation-settings-title">每日额度</h2>
      <section class="access-section" aria-labelledby="access-quota-title">
        <div class="access-actions">
          <h3 id="access-quota-title">每日额度</h3>
          <button type="button" class="button soft" data-access-refresh>刷新个人额度</button>
        </div>
        <p class="generation-help">同一模型分类的不同版本和来源共享额度，生图和视频分开计算。仅成功保存的结果计入已用，每日北京时间 0 点重置。</p>
        <div data-access-quota></div>
        <p class="access-feedback" role="status" data-access-personal-status></p>
      </section>
      <section class="access-section" aria-labelledby="access-records-title">
        <h3 id="access-records-title">额度记录</h3>
        <h4>待结算任务</h4>
        <div data-access-pending></div>
        <h4>最近记录</h4>
        <div data-access-records></div>
      </section>
      ${user.role === 'admin' ? `<section class="access-section" aria-labelledby="access-admin-title">
        <h3 id="access-admin-title" tabindex="-1"${manage ? ' autofocus' : ''}>额度与并发管理</h3>
        <form class="access-section" data-access-defaults>
          <h4>全局默认额度</h4>
          <p class="generation-help" id="access-defaults-help">每个分类独立计数。分类留空时使用对应的默认值。填 0 仅限制跟随该全局设置的用户，个人额度优先。保存后次日北京时间 0 点生效。</p>
          <div class="access-fields" data-limit-fields></div>
          <div class="access-actions">
            <button type="submit" class="button dark" disabled>保存全局默认额度</button>
            <button type="button" class="button soft" data-access-defaults-refresh>读取全局默认</button>
          </div>
          <p class="access-feedback" role="status"></p>
        </form>
        <form class="access-section" data-access-user-form>
          <h4>用户单独额度</h4>
          <label class="field">用户 ID<input name="userId" type="text" required autocomplete="off" spellcheck="false"
            aria-describedby="access-user-help" pattern="user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"></label>
          <p class="generation-help" id="access-user-help">先读取用户额度。个人分类设置优先，其次为个人默认值，两项都留空则跟随全局设置。填 0 禁止生成，保存后立即生效。</p>
          <div class="access-fields" data-limit-fields></div>
          <div class="access-actions">
            <button type="button" class="button soft" data-access-user-load>读取用户额度</button>
            <button type="submit" class="button dark" disabled>保存用户额度</button>
            <button type="button" class="button soft" data-access-reset>恢复默认额度</button>
          </div>
          <p class="access-feedback" role="status"></p>
        </form>
        <form class="access-section" data-access-scheduler>
          <h4>生成并发</h4>
          <p class="generation-help" id="access-scheduler-help">生图、视频与 Muse 对话共用并发上限（1–8）。小内存服务器建议保持低并发，实测资源稳定后再按需调高。</p>
          <div class="access-fields">
            <label class="field">总并发<input name="total" type="number" required min="1" max="8" step="1" disabled aria-describedby="access-scheduler-help"></label>
            <label class="field">每用户并发<input name="perUser" type="number" required min="1" max="8" step="1" disabled></label>
          </div>
          <div class="access-actions">
            <button type="submit" class="button dark" disabled>保存并发设置</button>
            <button type="button" class="button soft" data-access-scheduler-refresh>读取并发设置</button>
          </div>
          <p class="access-feedback" role="status"></p>
        </form>
        <section class="access-section" aria-labelledby="access-reconcile-title">
          <div class="access-actions">
            <h4 id="access-reconcile-title">待对账预占</h4>
            <button type="button" class="button soft" data-access-admin-refresh>刷新待对账</button>
          </div>
          <p class="generation-help">列表含进行中的预占。仅在核实任务未生成结果且已经停止后释放。</p>
          <div data-access-admin-pending></div>
          <p class="access-feedback" role="status" data-access-admin-status></p>
        </section>
      </section>` : ''}
      <div class="mini-form-actions"><button type="button" class="button soft" data-close="generation-settings">关闭</button></div>
    </div>`;
    const panel = dialog.firstElementChild;
    const query = selector => panel.querySelector(selector);
    const current = () => dialog.open && !dialog.classList.contains('closing') && panel.isConnected && session().epoch === epoch;
    const busy = new Set();
    const run = async (status, button, activity, action, fallback) => {
      if (!current() || busy.has(status)) return;
      busy.add(status);
      // 回填可能重建整组额度输入框，等待期间阻止编辑，失败时保留原值。
      const limitInputs = button.form?.querySelectorAll('[data-limit-fields] input:enabled, input[name="userId"]:enabled') ?? [];
      for (const input of limitInputs) input.disabled = true;
      button.setAttribute('aria-disabled', 'true');
      status.classList.remove('auth-error');
      status.textContent = activity;
      try {
        const message = await action();
        if (current()) status.textContent = message;
      } catch (error) {
        if (current()) {
          status.classList.add('auth-error');
          status.textContent = fallback || error.message;
        }
      } finally {
        for (const input of limitInputs) input.disabled = false;
        busy.delete(status);
        button.removeAttribute('aria-disabled');
      }
    };
    const personalStatus = query('[data-access-personal-status]');
    const refreshPersonal = query('[data-access-refresh]');
    const pendingList = attachPagedJobList(query('[data-access-pending]'), { empty: '暂无待结算任务。', label: '待结算任务' });
    const recordsList = attachPagedJobList(query('[data-access-records]'), { empty: '暂无额度记录。', compact: true, collapsible: true, label: '最近记录' });
    const loadPersonal = () => run(personalStatus, refreshPersonal, '正在读取每日额度…', async () => {
      const data = await request(accessPath);
      if (!current()) return '';
      const exempt = data.exempt === true;
      const rows = data.categories;
      query('[data-access-quota]').innerHTML = rows.length ? `<table class="access-quota">
        <caption>${escape(data.date)} · 北京时间</caption>
        <thead><tr><th scope="col">模型分类</th><th scope="col">上限</th><th scope="col">已用</th><th scope="col">预占</th><th scope="col">剩余</th></tr></thead>
        <tbody>${rows.map(row => `<tr><th scope="row">${escape(row.category)}<small>${row.kind === 'image' ? '生图（张）' : '视频（次）'}</small></th>
          <td>${exempt ? '不限' : escape(row.limit)}</td><td>${escape(row.used)}</td><td>${escape(row.reserved)}</td><td>${exempt ? '不限' : escape(row.remaining)}</td></tr>`).join('')}</tbody>
      </table>` : '<p class="generation-help">暂无可用的模型分类。</p>';
      pendingList.setJobs(data.pending);
      recordsList.setJobs(data.records);
      if (data.hasUnclassified && !exempt) return '今天有旧任务无法确认模型分类，其用量和预占暂计入同类型的每个分类，明天重置。';
      return exempt ? '管理员不占用每日额度。' : '每日额度已更新。';
    });
    refreshPersonal.addEventListener('click', loadPersonal);

    if (user.role === 'admin') {
      function showLimits(form, data, personal) {
        const limits = personal ? data.customLimits : data;
        const container = form.querySelector('[data-limit-fields]');
        const rows = data.categories ?? [];
        const input = 'type="number" min="0" max="9007199254740991" step="1"';
        const help = personal ? 'access-user-help' : 'access-defaults-help';
        const base = (name, label, pending, fallback) => `<label class="field">${label}
          <input name="${name}" ${input} ${personal ? '' : 'required'} aria-describedby="${help}"
            value="${escape(pending ?? limits?.[name] ?? '')}" placeholder="全局 ${escape(fallback)}"></label>`;
        container.innerHTML = base('imageDaily', '每个生图分类默认（张）', data.pendingImageDaily, data.defaultImageDaily)
          + base('videoDaily', '每个视频分类默认（次）', data.pendingVideoDaily, data.defaultVideoDaily)
          + rows.map(({ kind, category, limit, defaultLimit }, index) => {
            const override = limits?.categoryLimits?.find(row => row.kind === kind && row.category === category);
            return `<label class="field"><span>${escape(category)} · ${kind === 'image' ? '生图（张）' : '视频（次）'}</span>
              <input ${input} data-limit-index="${index}" aria-describedby="${help}" value="${escape(override?.limit ?? '')}">
              <small>当前上限 ${escape(limit)}${personal ? ' · 全局 ' + escape(defaultLimit) : ''}</small></label>`;
          }).join('');
        const fields = [...container.querySelectorAll('[data-limit-index]')];
        const updateHints = () => fields.forEach((field, index) => {
          const row = rows[index];
          const value = form.elements[row.kind + 'Daily'].value;
          field.placeholder = value ? '默认 ' + value : personal ? '全局 ' + row.defaultLimit : '使用默认值';
        });
        container.oninput = updateHints;
        updateHints();
        form.querySelector('[type="submit"]').disabled = false;
        return () => ({
          imageDaily: form.elements.imageDaily.value === '' ? null : form.elements.imageDaily.valueAsNumber,
          videoDaily: form.elements.videoDaily.value === '' ? null : form.elements.videoDaily.valueAsNumber,
          categoryLimits: fields.flatMap((field, index) => {
            const { kind, category } = rows[index];
            return field.value === '' ? [] : [{ kind, category, limit: field.valueAsNumber }];
          })
        });
      }

      const defaultsForm = query('[data-access-defaults]');
      const defaultsStatus = defaultsForm.querySelector('[role="status"]');
      const saveDefaults = defaultsForm.querySelector('[type="submit"]');
      const refreshDefaults = query('[data-access-defaults-refresh]');
      let readDefaults;
      let defaultsRevision;
      const loadDefaults = () => run(defaultsStatus, refreshDefaults, '正在读取全局默认额度…', async () => {
        const data = await request(`${adminAccessPath}/defaults`);
        if (!current()) return '';
        readDefaults = showLimits(defaultsForm, data, false);
        defaultsRevision = data.revision;
        return data.effectiveDate
          ? `输入框显示 ${data.effectiveDate} 起的设置。今天每个分类默认生图 ${data.imageDaily} 张、视频 ${data.videoDaily} 次。`
          : '已读取当前生效的全局额度。';
      });
      refreshDefaults.addEventListener('click', loadDefaults);
      defaultsForm.addEventListener('submit', event => {
        event.preventDefault();
        if (!readDefaults) return;
        run(defaultsStatus, saveDefaults, '正在保存全局默认额度…', async () => {
          const body = { ...readDefaults(), expectedRevision: defaultsRevision };
          const data = await request(`${adminAccessPath}/defaults`, { method: 'PUT', body });
          defaultsRevision = data.revision;
          return `已保存，${data.effectiveDate} 北京时间 0 点生效。今天的额度保持不变。`;
        });
      });

      const userForm = query('[data-access-user-form]');
      const userFields = userForm.elements;
      const userStatus = userForm.querySelector('[role="status"]');
      const saveQuota = userForm.querySelector('[type="submit"]');
      const loadQuota = query('[data-access-user-load]');
      const resetLimits = query('[data-access-reset]');
      const userPath = id => `${adminAccessPath}/${encodeURIComponent(id)}`;
      let readUserLimits;
      let loadedId;
      let userRevision;
      const showUser = data => {
        loadedId = data.userId;
        userRevision = data.revision;
        readUserLimits = showLimits(userForm, data, true);
      };
      userFields.userId.addEventListener('input', () => {
        loadedId = null;
        userRevision = undefined;
        readUserLimits = null;
        saveQuota.disabled = true;
        userForm.querySelector('[data-limit-fields]').replaceChildren();
        userStatus.textContent = '';
      });
      loadQuota.addEventListener('click', () => {
        if (!userFields.userId.reportValidity()) return;
        const id = userFields.userId.value;
        run(userStatus, loadQuota, '正在读取用户额度…', async () => {
          const data = await request(userPath(id));
          if (!current() || userFields.userId.value !== id) return '';
          showUser(data);
          return data.exempt ? '此用户是管理员，不受每日额度限制。' : '已读取用户额度。';
        });
      });
      userForm.addEventListener('submit', event => {
        event.preventDefault();
        const id = userFields.userId.value;
        if (!readUserLimits || id !== loadedId) return;
        run(userStatus, saveQuota, '正在保存用户额度…', async () => {
          const body = { ...readUserLimits(), expectedRevision: userRevision };
          const data = await request(userPath(id), { method: 'PUT', body });
          if (id === user.id) loadPersonal();
          if (!current() || userFields.userId.value !== id) return '';
          showUser(data);
          return '已保存用户额度。';
        });
      });
      resetLimits.addEventListener('click', () => {
        if (!userFields.userId.reportValidity()) return;
        const id = userFields.userId.value;
        run(userStatus, resetLimits, '正在核对用户额度…', async () => {
          const expectedRevision = loadedId === id ? userRevision : (await request(userPath(id))).revision;
          if (!current() || userFields.userId.value !== id) return '';
          if (!await confirmAction({ title: '恢复默认额度', description: `用户 ${id} 的全部分类将改为跟随全局默认额度。`, label: '确认恢复' }) || !current()) return '';
          userStatus.textContent = '正在恢复默认额度…';
          const data = await request(userPath(id), { method: 'DELETE', body: { expectedRevision } });
          if (id === user.id) loadPersonal();
          if (!current() || userFields.userId.value !== id) return '';
          showUser(data);
          return '已恢复为跟随全局默认额度。';
        });
      });

      const schedulerForm = query('[data-access-scheduler]');
      const schedulerFields = schedulerForm.elements;
      const saveScheduler = schedulerForm.querySelector('[type="submit"]');
      const schedulerStatus = schedulerForm.querySelector('[role="status"]');
      const refreshScheduler = query('[data-access-scheduler-refresh]');
      const showScheduler = ({ total, perUser }) => {
        schedulerFields.total.value = total;
        schedulerFields.perUser.value = perUser;
        schedulerFields.total.disabled = schedulerFields.perUser.disabled = saveScheduler.disabled = false;
      };
      const loadScheduler = () => run(schedulerStatus, refreshScheduler, '正在读取并发设置…', async () => {
        const data = await request(schedulerPath);
        if (current()) showScheduler(data);
        return '并发设置已读取。';
      });
      refreshScheduler.addEventListener('click', loadScheduler);
      schedulerForm.addEventListener('submit', event => {
        event.preventDefault();
        const body = { total: schedulerFields.total.valueAsNumber, perUser: schedulerFields.perUser.valueAsNumber };
        run(schedulerStatus, saveScheduler, '正在保存并发设置…', async () => {
          const data = await request(schedulerPath, { method: 'PUT', body });
          if (current()) showScheduler(data);
          return '并发设置已保存。';
        });
      });

      const adminPending = query('[data-access-admin-pending]');
      const adminStatus = query('[data-access-admin-status]');
      const refreshAdmin = query('[data-access-admin-refresh]');
      const adminPendingList = attachPagedJobList(adminPending, { empty: '暂无待对账预占。', canRelease: true, label: '待对账预占' });
      const loadPending = () => run(adminStatus, refreshAdmin, '正在读取待对账预占…', async () => {
        const data = await request(adminAccessPath);
        if (current()) adminPendingList.setJobs(data.pending);
        return '待对账预占已更新。';
      });
      refreshAdmin.addEventListener('click', loadPending);
      adminPending.addEventListener('click', event => {
        const button = event.target.closest('[data-release-index]');
        if (!button) return;
        const { userId, jobId, canReconcile } = adminPendingList.getJobs()[Number(button.dataset.releaseIndex)];
        run(adminStatus, button, '', async () => {
          const confirmation = await confirmAction(canReconcile ? {
            title: '核对生图结果', label: '确认已核实并结算', noteLabel: '核对依据（请勿填写密钥等敏感信息）',
            description: `请先在来源服务核实任务 ${jobId} 已结束。系统会按站内已保存的图片数量结算，没有图片则释放预占。此操作不会重新提交任务。`
          } : { title: '释放额度预占', description: `确认任务 ${jobId} 已停止且没有结果？释放后该任务的预占额度将返还。`, label: '确认释放' });
          if (!confirmation || !current()) return '';
          adminStatus.textContent = canReconcile ? '正在结算…' : '正在释放预占…';
          const result = canReconcile
            ? await request(`${adminAccessPath}/reconcile-image`, { method: 'POST', body: { userId, jobId, confirmed: true, note: confirmation } })
            : await request(`${adminAccessPath}/release`, { method: 'POST', body: { userId, jobId } });
          if (current()) {
            const restoreFocus = document.activeElement === button;
            adminPendingList.setJobs(adminPendingList.getJobs().filter(job => job.userId !== userId || job.jobId !== jobId));
            if (restoreFocus) refreshAdmin.focus();
            if (userId === user.id) loadPersonal();
          }
          return canReconcile ? `已核对，按 ${result.actual} 张图片结算。` : '预占额度已释放。';
        });
      });
      dialog.showModal();
      loadDefaults();
      loadScheduler();
      loadPending();
    } else {
      dialog.showModal();
    }
    loadPersonal();
  }

  const sourceKinds = [{ kind: 'image', label: '图片来源' }, { kind: 'video', label: '视频来源' }];
  const adapterLabel = () => 'OpenAI 兼容';
  // 常用比例用下拉多选；时长只填最短和最长秒数。
  const ratioPresets = ['1:1', '16:9', '9:16', '4:3', '3:4'];
  const chosen = (list, value) => (Array.isArray(list) ? list : []).includes(value);
  // 预设之外的历史比例继续显示并保持选中，避免编辑保存时被静默丢弃。
  const ratioValues = selected => [...ratioPresets, ...(Array.isArray(selected) ? selected : []).filter(value => !ratioPresets.includes(value))];
  const selectedRatios = selected => ratioValues(selected).filter(value => chosen(selected, value));
  const nativeRatioPopover = 'popover' in HTMLElement.prototype;
  const ratioPicker = (selected, index) => {
    const values = ratioValues(selected), picked = selectedRatios(selected);
    const summary = picked.length ? picked.join('、') : '请选择比例';
    const id = `source-ratios-${index}`;
    return `<div class="ratio-select" data-ratio-select>
      <button type="button" class="ratio-select-toggle" data-ratio-toggle popovertarget="${id}" aria-controls="${id}" aria-expanded="false" aria-label="可选比例：${escape(summary)}">
        <span data-ratio-summary>${escape(summary)}</span><span class="ratio-select-arrow" aria-hidden="true">${svgIcon('chevron-down')}</span>
      </button>
      <div class="ratio-select-menu" id="${id}" data-ratio-menu ${nativeRatioPopover ? 'popover="auto"' : 'hidden'} role="group" aria-label="可选比例">${values.map(value =>
        `<label class="ratio-select-option"><input type="checkbox" data-preset="ratio" value="${escape(value)}" ${chosen(selected, value) ? 'checked' : ''}>${escape(value)}</label>`).join('')}</div>
    </div>`;
  };
  const durationRange = (min, max) => `<div class="duration-range">
    <label class="generation-model-field">最短时长（秒）<input data-field="minDuration" type="number" min="1" max="60" step="1" required value="${escape(min ?? 5)}"></label>
    <label class="generation-model-field">最长时长（秒）<input data-field="maxDuration" type="number" min="1" max="60" step="1" required value="${escape(max ?? 5)}"></label>
  </div>`;

  function sourceRow(source) {
    const enabledModels = source.models.filter(model => model.enabled);
    const defaultModel = source.models.find(model => model.id === source.defaultModel);
    const modelText = source.models.length ? `启用 ${enabledModels.length} / ${source.models.length} 个模型` : '尚未配置模型';
    return `<li class="source-row" data-source-id="${escape(source.id)}">
      <div class="source-row-main">
        <strong>${escape(source.name)}</strong>
        <span class="source-chip">${adapterLabel(source.type)}</span>
        <span class="source-chip ${source.enabled ? 'on' : 'off'}">${source.enabled ? '已启用' : '已停用'}</span>
        ${source.hasApiKey ? '' : '<span class="source-chip warn">缺少密钥</span>'}
      </div>
      <p class="source-row-meta">${escape(source.baseUrl)}</p>
      <p class="source-row-meta">${modelText}${defaultModel ? ` · 默认 ${escape(defaultModel.name)}` : ''}</p>
      <div class="source-row-actions"><button type="button" class="button soft" data-source-edit>编辑</button></div>
    </li>`;
  }

  function defaultModelOptions(models, selected) {
    const enabled = models.filter(item => item.enabled);
    if (!enabled.length) return '<option value="">暂无启用模型</option>';
    const activeId = enabled.some(item => item.id === selected) ? selected : enabled[0].id;
    return enabled.map(item => `<option value="${escape(item.id)}" ${item.id === activeId ? 'selected' : ''}>${escape(item.name || item.id)}</option>`).join('');
  }

  function sourceEditor(source, kind) {
    return `<form class="source-card" data-source-id="${escape(source.id || '')}" data-source-kind="${kind}">
      <div class="source-editor-head">
        <h3>${source.id ? '编辑来源' : '新增来源'}</h3>
        <div class="source-row-actions"><span class="source-chip">${kind === 'image' ? '图片' : '视频'}</span><span class="source-chip">OpenAI 兼容</span></div>
      </div>
      <input type="hidden" name="type" value="openai">
      <label class="field">来源名称<input name="name" required maxlength="50" value="${escape(source.name || '')}"></label>
      <label class="field">API Base URL<input name="baseUrl" type="url" required value="${escape(source.baseUrl || '')}" placeholder="https://api.example.com/v1"></label>
      <label class="field">API Key<input name="apiKey" type="password" autocomplete="new-password" placeholder="${source.hasApiKey ? '已配置 · 留空保留原密钥' : '输入 Key 或 Bearer Key'}"></label>
      <div class="access-actions">
        <label class="generation-check"><input name="clearKey" type="checkbox">清除已保存的密钥</label>
        <label class="generation-check"><input name="enabled" type="checkbox" ${source.enabled ? 'checked' : ''}>启用此来源</label>
      </div>
      <div class="access-actions">
        <button type="button" class="button soft" data-source-test>测试连接并读取模型</button>
        ${source.id ? '<button type="button" class="button soft" data-source-remove>删除来源</button>' : ''}
      </div>
      <p class="access-feedback" role="status" data-source-connection-status></p>
      <div data-source-picker></div>
      <div class="generation-models" data-source-models>${sourceModelRows(source.models, kind)}</div>
      <label class="field">默认模型<select name="defaultModel">${defaultModelOptions(source.models, source.defaultModel)}</select></label>
      <p class="access-feedback" role="status" data-source-save-status></p>
      <div class="source-editor-actions">
        <button type="button" class="button soft" data-source-cancel>取消</button>
        <button type="submit" class="button dark">保存来源</button>
      </div>
    </form>`;
  }

  function sourceModelRows(models, kind) {
    return models.map((item, index) => `<div class="generation-model" data-model-index="${index}">
          <label class="generation-check"><input type="checkbox" data-field="enabled" ${item.enabled ? 'checked' : ''}><span title="${escape(item.id)}">${escape(item.id)}</span></label>
          <label class="generation-model-field">别称<input data-field="name" maxlength="40" value="${escape(item.name || item.id.slice(0, 40))}"></label>
          <label class="generation-model-field">模型分类<input data-field="category" maxlength="30" value="${escape(item.category || (kind === 'image' ? 'GPT Image' : 'Seedance'))}"></label>
          ${kind === 'image' ? `<label class="generation-model-field">最少张数<input data-field="minCount" type="number" min="1" max="4" value="${item.minCount ?? 1}"></label>
          <label class="generation-model-field">最多张数<input data-field="maxCount" type="number" min="1" max="4" value="${item.maxCount ?? 4}"></label>
          <div class="generation-model-field">可选比例${ratioPicker(item.ratios ?? Object.keys(imageRatios), index)}</div>
          <label class="generation-check"><input type="checkbox" data-field="customSize" ${item.customSize ?? true ? 'checked' : ''}>支持自定义尺寸</label>` : durationRange(item.minDuration, item.maxDuration) + `
          <div class="generation-model-field">可选比例${ratioPicker(item.ratios ?? ['16:9', '9:16', '1:1', '4:3', '3:4'], index)}</div>`}
          <label class="generation-check"><input type="checkbox" data-field="references" ${item.references ?? true ? 'checked' : ''}>支持参考图</label>
          <label class="generation-model-field">最多参考图<input data-field="maxReferences" type="number" min="0" max="20" value="${item.maxReferences ?? 4}"></label>
        </div>`).join('') || '<p class="generation-help">测试连接后选择要配置的模型。</p>';
  }

  function sourceModelPicker(models, configured) {
    return `<fieldset class="source-model-picker">
      <legend>选择要配置的模型</legend>
      <search><label class="field">搜索模型 ID<input type="search" data-source-model-filter autocomplete="off" spellcheck="false"></label></search>
      <div class="source-model-options">
        ${[...models.keys()].map(id => `<label class="generation-check"><input type="checkbox" data-source-model-option value="${escape(id)}"${configured.has(id) ? ' checked' : ''}><span>${escape(id)}</span></label>`).join('')}
        <p class="generation-help" data-source-model-empty hidden>没有匹配的模型。</p>
      </div>
      <p class="generation-help" role="status" data-source-model-count>已选 ${configured.size} 个模型，最多 50 个。</p>
      <div class="source-editor-actions">
        <button type="button" class="button soft" data-source-picker-cancel>取消选择</button>
        <button type="button" class="button dark" data-source-picker-apply>应用所选模型</button>
      </div>
    </fieldset>`;
  }

  async function openSettings() {
    if (session().user?.role !== 'admin') return;
    const epoch = session().epoch;
    if (dialog.open) return;
    const hasCached = sourcesCache.epoch === epoch && Array.isArray(sourcesCache.data);
    dialog.innerHTML = `<div class="mini-form generation-form">
      <button type="button" class="icon-button close" data-close="generation-settings" aria-label="关闭生成来源管理">${svgIcon('x')}</button>
      <h2 id="generation-settings-title">生成来源</h2>
      <p class="generation-help">创作台按「来源 · 模型」区分。同类型模型的「模型分类」名称相同时共享每日额度，修改分类只影响新任务。密钥只保存在服务端，留空表示保留原密钥。</p>
      <p class="access-feedback" role="status" data-source-status></p>
      <div data-source-view></div>
      <div class="mini-form-actions"><button type="button" class="button soft" data-close="generation-settings">关闭</button></div>
    </div>`;
    const panel = dialog.firstElementChild;
    const isCurrent = () => panel.isConnected && session().epoch === epoch;
    const view = panel.querySelector('[data-source-view]');
    const listStatus = panel.querySelector('[data-source-status]');
    let list = hasCached ? sourcesCache.data : [];
    let activeSourceId = '';
    let modelCandidates = new Map();
    let modelSettings = new Map();
    const renderList = (message = '', focusId = '', originRect = null) => {
      view.innerHTML = sourceKinds.map(({ kind, label }) => {
        const items = list.filter(source => source.kind === kind);
        return `<section class="access-section" aria-labelledby="source-${kind}-title">
          <div class="access-actions"><h3 id="source-${kind}-title">${label}</h3><button type="button" class="button soft" data-source-add="${kind}">新增来源</button></div>
          ${items.length ? `<ul class="source-list">${items.map(sourceRow).join('')}</ul>` : '<p class="generation-help">暂无来源，点击「新增来源」开始配置。</p>'}
        </section>`;
      }).join('');
      listStatus.textContent = message;
      dialog.scrollTop = 0;
      const targetId = focusId || activeSourceId;
      activeSourceId = '';
      if (originRect && originRect.width > 0) {
        const matchRow = targetId ? view.querySelector(`.source-row[data-source-id="${CSS.escape(targetId)}"]`) : null;
        if (reduceMotion.matches) {
          view.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: 'ease-out' });
        } else {
          const duration = motionDur(220);
          if (matchRow) {
            const last = matchRow.getBoundingClientRect();
            if (last.width > 0 && last.height > 0) {
              const dx = originRect.left - last.left, dy = originRect.top - last.top;
              const sx = Math.max(0.65, Math.min(1.25, originRect.width / last.width));
              const sy = Math.max(0.65, Math.min(1.5, originRect.height / last.height));
              matchRow.animate([
                { transformOrigin: '0 0', transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
                { transformOrigin: '0 0', transform: 'none' }
              ], { duration, easing: EASE_OUT });
            }
          } else {
            view.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration, easing: EASE_OUT });
          }
        }
      }
      const focus = focusId && view.querySelector(`[data-source-id="${CSS.escape(focusId)}"] [data-source-edit]`);
      if (focus) focus.focus();
    };
    const showEditor = (source, kind, originEl = null) => {
      const originRect = originEl?.isConnected ? originEl.getBoundingClientRect() : null;
      activeSourceId = source.id || '';
      modelCandidates = new Map();
      modelSettings = new Map(source.models.map(model => [model.id, model]));
      view.innerHTML = sourceEditor(source, kind);
      listStatus.textContent = '';
      dialog.scrollTop = 0;
      const card = view.querySelector('.source-card');
      if (card && originRect && originRect.width > 0) {
        if (reduceMotion.matches) {
          card.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: 'ease-out' });
        } else {
          const last = card.getBoundingClientRect();
          if (last.width > 0 && last.height > 0) {
            const duration = motionDur(220);
            const dy = Math.max(-24, Math.min(24, originRect.top - last.top));
            card.animate([
              { transformOrigin: '50% 0', transform: `translateY(${dy}px) scale(.97)`, opacity: 0.2 },
              { transformOrigin: '50% 0', transform: 'none', opacity: 1 }
            ], { duration, easing: EASE_OUT });
          }
        }
      }
      view.querySelector('input[name="name"]')?.focus({ preventScroll: true });
    };
    let cardBusy = false;
    const setCardBusy = (card, busy) => {
      cardBusy = busy;
      for (const control of card.querySelectorAll('[data-source-test],[data-source-remove],[data-source-cancel],[type="submit"],.source-model-picker')) control.disabled = busy;
    };
    const syncDefaultSelect = card => {
      const select = card.querySelector('select[name="defaultModel"]');
      if (!select) return;
      const body = readCard(card);
      select.innerHTML = defaultModelOptions(body.models, body.defaultModel);
    };
    const reload = async () => {
      list = await fetchSources({ force: true });
      invalidateConfig();
      prefetchConfig();
      onSourcesChanged?.();
    };
    const bindRatioHighlight = menu => {
      if (!menu || menu.dataset.highlightBound === '1') return;
      menu.dataset.highlightBound = '1';
      menu.classList.add('menu-panel', 'has-highlight');
      const pill = document.createElement('span');
      pill.className = 'menu-highlight';
      pill.setAttribute('aria-hidden', 'true');
      menu.prepend(pill);
      let lastBox = null;
      const move = opt => {
        const mRect = menu.getBoundingClientRect(), oRect = opt.getBoundingClientRect();
        const y = oRect.top - mRect.top + menu.scrollTop, h = oRect.height;
        pill.getAnimations?.().forEach(a => a.cancel());
        pill.style.height = `${h}px`;
        pill.style.transform = `translateY(${y}px)`;
        pill.style.opacity = '1';
        if (lastBox && !reduceMotion.matches && Math.abs(lastBox.y - y) > 0.5) {
          pill.animate([{ transform: `translateY(${lastBox.y}px)` }, { transform: `translateY(${y}px)` }], { duration: motionDur(220), easing: EASE_CONT });
        }
        lastBox = { y, h };
      };
      menu.addEventListener('pointerover', e => { const opt = e.target.closest('.ratio-select-option'); if (opt && menu.contains(opt)) move(opt); });
      menu.addEventListener('focusin', e => { const opt = e.target.closest('.ratio-select-option'); if (opt && menu.contains(opt)) move(opt); });
      menu.addEventListener('pointerleave', () => { pill.style.opacity = '0'; lastBox = null; });
    };
    const closeFallbackRatioMenus = except => {
      for (const menu of panel.querySelectorAll('[data-ratio-menu]:not([hidden])')) {
        if (menu.parentElement === except) continue;
        menu.hidden = true;
        menu.parentElement.querySelector('[data-ratio-toggle]').setAttribute('aria-expanded', 'false');
      }
    };
    panel.addEventListener('beforetoggle', event => {
      const menu = event.target;
      if (!menu.matches('[data-ratio-menu]')) return;
      const opening = event.newState === 'open';
      menu.parentElement.querySelector('[data-ratio-toggle]').setAttribute('aria-expanded', String(opening));
      if (opening) bindRatioHighlight(menu);
    }, true);
    const syncRatioSummary = select => {
      const picked = [...select.querySelectorAll('[data-preset="ratio"]:checked')].map(input => input.value);
      const summary = picked.length ? picked.join('、') : '请选择比例';
      select.querySelector('[data-ratio-summary]').textContent = summary;
      select.querySelector('[data-ratio-toggle]').setAttribute('aria-label', '可选比例：' + summary);
    };
    const readConnection = card => {
      const { baseUrl, apiKey, clearKey } = card.elements;
      return { id: card.dataset.sourceId || undefined, kind: card.dataset.sourceKind, type: 'openai',
        baseUrl: baseUrl.value.trim(), apiKey: apiKey.value, clearKey: clearKey.checked };
    };
    const readCard = card => {
      const kind = card.dataset.sourceKind;
      const fields = card.elements;
      const models = [...card.querySelectorAll('[data-model-index]')].map(row => {
        const value = field => row.querySelector(`[data-field="${field}"]`);
        const picked = preset => [...row.querySelectorAll(`[data-preset="${preset}"]:checked`)].map(input => input.value);
        const base = { id: row.querySelector('span[title]').title, enabled: value('enabled').checked, name: value('name').value.trim(),
          category: value('category').value.trim(), references: value('references').checked,
          maxReferences: Number(value('maxReferences').value) };
        if (kind === 'image') return { ...base, minCount: Number(value('minCount').value), maxCount: Number(value('maxCount').value),
          ratios: picked('ratio'), customSize: value('customSize').checked };
        return { ...base, ratios: picked('ratio'), minDuration: Number(value('minDuration').value), maxDuration: Number(value('maxDuration').value) };
      });
      return { ...readConnection(card), name: fields.name.value.trim(), enabled: fields.enabled.checked, models, defaultModel: fields.defaultModel.value };
    };
    panel.addEventListener('click', async event => {
      if (!nativeRatioPopover) {
        const toggle = event.target.closest('[data-ratio-toggle]');
        const select = event.target.closest('[data-ratio-select]');
        if (toggle) {
          const menu = select.querySelector('[data-ratio-menu]');
          const opening = menu.hidden;
          closeFallbackRatioMenus();
          if (opening) {
            menu.style.removeProperty('--ratio-menu-room');
            menu.hidden = false;
            const trigger = toggle.getBoundingClientRect(), frame = dialog.getBoundingClientRect();
            const above = trigger.top - frame.top, below = frame.bottom - trigger.bottom;
            const opensBelow = above < menu.offsetHeight + 4 && below > above;
            menu.classList.toggle('opens-below', opensBelow);
            menu.style.setProperty('--ratio-menu-room', `${Math.max(0, (opensBelow ? below : above) - 4)}px`);
            bindRatioHighlight(menu);
            toggle.setAttribute('aria-expanded', 'true');
          }
          return;
        }
        closeFallbackRatioMenus(select);
      }
      const add = event.target.closest('[data-source-add]');
      if (add) {
        showEditor({ id: '', name: '', type: 'openai', baseUrl: '', enabled: false, models: [] }, add.dataset.sourceAdd, add);
        return;
      }
      const edit = event.target.closest('[data-source-edit]');
      if (edit) {
        const row = edit.closest('[data-source-id]');
        const source = list.find(item => item.id === row.dataset.sourceId);
        if (source) showEditor(source, source.kind, row);
        return;
      }
      const card = event.target.closest('.source-card');
      if (!card || cardBusy) return;
      const status = card.querySelector('[data-source-connection-status]');
      const picker = card.querySelector('[data-source-picker]');
      if (event.target.closest('[data-source-cancel]')) { renderList('', activeSourceId, card.getBoundingClientRect()); return; }
      const apply = event.target.closest('[data-source-picker-apply]');
      if (apply || event.target.closest('[data-source-picker-cancel]')) {
        if (apply) {
          const selected = [...picker.querySelectorAll('[data-source-model-option]:checked')];
          if (selected.length > 50) {
            picker.querySelector('[data-source-model-count]').textContent = `已选 ${selected.length} 个模型，请减少到 50 个以内。`;
            return;
          }
          const { models, kind, defaultModel } = readCard(card);
          for (const model of models) modelSettings.set(model.id, model);
          const applied = selected.map(({ value }) => modelSettings.get(value) || modelCandidates.get(value));
          card.querySelector('[data-source-models]').innerHTML = sourceModelRows(applied, kind);
          card.elements.defaultModel.innerHTML = defaultModelOptions(applied, defaultModel);
          status.textContent = `已选择 ${applied.length} 个模型，请保存来源。`;
        } else {
          status.textContent = '';
        }
        picker.replaceChildren();
        card.querySelector('[data-source-test]').focus();
        return;
      }
      const action = event.target.closest('[data-source-test],[data-source-remove]');
      if (!action) return;
      if (action.dataset.sourceTest !== undefined) {
        const connection = readConnection(card);
        status.textContent = '正在测试连接…';
        setCardBusy(card, true);
        try {
          const result = await request(sourceTestPath, { method: 'POST', body: { ...connection, apiKey: connection.apiKey || undefined } });
          if (!isCurrent()) return;
          const currentConnection = readConnection(card);
          if (JSON.stringify(currentConnection) !== JSON.stringify(connection)) {
            status.textContent = '连接设置已更改，请重新测试。';
            return;
          }
          const discovered = new Map(result.models.map(model => [model.id, model]));
          const configured = new Map(readCard(card).models.map(model => [model.id, model]));
          modelCandidates = new Map([...discovered, ...configured]);
          status.textContent = `连接成功，读取到 ${discovered.size} 个模型。`;
          if (modelCandidates.size) {
            picker.innerHTML = sourceModelPicker(modelCandidates, configured);
            picker.querySelector('[data-source-model-filter]').focus();
          } else {
            picker.replaceChildren();
          }
        } catch (error) { if (isCurrent()) status.textContent = error.message; }
        finally { setCardBusy(card, false); }
        return;
      }
      setCardBusy(card, true);
      try {
        const id = card.dataset.sourceId;
        const name = card.elements.name.value.trim();
        if (!await confirmAction({ title: '删除生成来源', description: `确认删除来源「${name}」？请先停用全部模型并保存来源，等活动任务结束后再删除。`, label: '确认删除' })) return;
        status.textContent = '正在删除来源…';
        await request(`${sourcesPath}/${encodeURIComponent(id)}`, { method: 'DELETE', body: { confirm: true } });
        if (!isCurrent()) return;
        await reload();
        if (isCurrent()) renderList(`已删除来源「${name}」。`);
      } catch (error) { if (isCurrent()) status.textContent = error.message; }
      finally { setCardBusy(card, false); }
    });
    panel.addEventListener('change', event => {
      const select = event.target.closest('[data-ratio-select]');
      if (select && event.target.matches('[data-preset="ratio"]')) syncRatioSummary(select);
      const card = event.target.closest('.source-card');
      if (!card) return;
      if (event.target.matches('[data-source-model-option]')) {
        const picker = event.target.closest('.source-model-picker');
        const count = picker.querySelectorAll('[data-source-model-option]:checked').length;
        picker.querySelector('[data-source-model-count]').textContent = `已选 ${count} 个模型，最多 50 个。`;
      }
      if (event.target.matches('[data-field="references"]') && event.target.checked) {
        const maxRefs = event.target.closest('[data-model-index]')?.querySelector('[data-field="maxReferences"]');
        if (maxRefs && Number(maxRefs.value) === 0) maxRefs.value = '4';
      }
      if (event.target.matches('[data-field="enabled"],[data-field="name"]')) syncDefaultSelect(card);
    });
    panel.addEventListener('input', event => {
      const card = event.target.closest('.source-card');
      if (!card) return;
      if (event.target.matches('[data-source-model-filter]')) {
        const picker = event.target.closest('.source-model-picker');
        const filter = event.target.value.trim().toLowerCase();
        let hasMatch = false;
        for (const option of picker.querySelectorAll('[data-source-model-option]')) {
          const matches = option.value.toLowerCase().includes(filter);
          option.closest('label').hidden = !matches;
          hasMatch ||= matches;
        }
        picker.querySelector('[data-source-model-empty]').hidden = hasMatch;
      }
      if (event.target.matches('[name="type"],[name="baseUrl"],[name="apiKey"],[name="clearKey"]')) {
        const picker = card.querySelector('[data-source-picker]');
        if (picker.firstElementChild) {
          picker.replaceChildren();
          card.querySelector('[data-source-connection-status]').textContent = '连接设置已更改，请重新测试。';
        }
      }
      if (event.target.matches('[data-field="name"]')) {
        syncDefaultSelect(card);
      }
    });
    panel.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && event.target.matches('[data-source-model-filter]')) event.preventDefault();
      if (nativeRatioPopover || event.key !== 'Escape') return;
      const select = event.target.closest('[data-ratio-select]');
      const menu = select?.querySelector('[data-ratio-menu]');
      if (!menu || menu.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      closeFallbackRatioMenus();
      select.querySelector('[data-ratio-toggle]').focus();
    });
    panel.addEventListener('submit', async event => {
      const card = event.target.closest('.source-card');
      if (!card) return;
      event.preventDefault();
      if (cardBusy || !card.reportValidity()) return;
      const apply = card.querySelector('[data-source-picker-apply]');
      if (apply) {
        card.querySelector('[data-source-connection-status]').textContent = '请先应用所选模型，或取消选择。';
        apply.focus();
        return;
      }
      const body = readCard(card);
      const status = card.querySelector('[data-source-save-status]');
      status.textContent = '正在保存来源…';
      setCardBusy(card, true);
      try {
        const result = await request(body.id ? `${sourcesPath}/${encodeURIComponent(body.id)}` : sourcesPath, { method: body.id ? 'PUT' : 'POST', body });
        if (!isCurrent()) return;
        await reload();
        if (isCurrent()) renderList(`已保存来源「${body.name}」。`, result.source.id, card.getBoundingClientRect());
      } catch (error) { if (isCurrent()) status.textContent = error.message; }
      finally { setCardBusy(card, false); }
    });
    if (hasCached) renderList();
    else view.innerHTML = '<p class="page-loading">正在读取生成来源…</p>';
    dialog.showModal();
    try {
      const snapshotBefore = hasCached ? JSON.stringify(list) : '';
      const latest = await fetchSources({ force: hasCached });
      if (!isCurrent()) return;
      if (!view.querySelector('.source-card')) {
        if (!hasCached || JSON.stringify(latest) !== snapshotBefore) {
          list = latest;
          renderList();
        }
      } else {
        list = latest;
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (!hasCached) listStatus.textContent = error.message;
    }
  }

  async function attachCreator({ draft, getCreative, references, changed, limits }) {
    const form = document.querySelector('#creative-form');
    const modelSelect = form.querySelector('#creative-model'), ratio = form.querySelector('#creative-ratio');
    const button = form.querySelector('#generate-button'), status = form.querySelector('.generation-status');
    const type = form.querySelector('#creative-type'), count = form.querySelector('#creative-count');
    const countField = count.closest('.field');
    const prompt = form.querySelector('#creative-prompt'), negative = form.querySelector('.creative-advanced');
    const description = form.closest('.creator-layout').querySelector('.creator-heading p:last-child');
    const draftRatios = ratio.innerHTML;
    let videoRatio = draft.ratio && draft.type === 'video' ? draft.ratio : '16:9';
    modelSelect.closest('.field').insertAdjacentHTML('afterend', '<label class="field" hidden>目标时长<select id="creative-duration"></select></label>');
    const duration = form.querySelector('#creative-duration');
    ratio.addEventListener('change', () => { if (type.value === 'video') videoRatio = ratio.value; });
    status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const presets = Object.entries(imageRatios);
    const savedSize = [draft.width, draft.height];
    const fallbackSize = Object.hasOwn(imageRatios, draft.ratio) ? imageRatios[draft.ratio] : imageRatios['1:1'];
    const [width, height] = savedSize.every(value => Number.isInteger(value) && value >= 1 && value <= 9999) ? savedSize : fallbackSize;
    const options = presets.map(([value, [, , label]]) => `<option value="${value}">${value} · ${label}</option>`).join('');
    ratio.closest('.field').insertAdjacentHTML('afterend', `<div class="generation-dimensions">
      <label class="field">图片比例<select id="creative-image-ratio" aria-describedby="creative-image-ratio-help">${options}<option value="custom">自定义尺寸</option></select></label>
      <div class="generation-custom-size"><label class="field">宽度（像素）<input id="creative-width" type="number" min="1" max="9999" step="1" value="${width}"></label><label class="field">高度（像素）<input id="creative-height" type="number" min="1" max="9999" step="1" value="${height}"></label></div>
      <p class="generation-help" id="creative-image-ratio-help"></p>
    </div>`);
    const imageRatio = form.querySelector('#creative-image-ratio'), dimensions = form.querySelector('.generation-dimensions');
    const ratioHelp = form.querySelector('#creative-image-ratio-help');
    imageRatio.value = presets.find(([, [w, h]]) => w === width && h === height)?.[0] ?? 'custom';
    function syncSize() {
      const custom = imageRatio.value === 'custom';
      const image = type.value === 'image';
      form.querySelector('.generation-custom-size').hidden = !custom;
      for (const input of dimensions.querySelectorAll('input')) { input.required = custom && image; input.disabled = !custom || !image; }
      if (!image) return;
      if (!custom) {
        const [w, h] = imageRatios[imageRatio.value];
        form.querySelector('#creative-width').value = w; form.querySelector('#creative-height').value = h;
      }
      let a = Number(form.querySelector('#creative-width').value), b = Number(form.querySelector('#creative-height').value);
      const w = a, h = b;
      if (a > 0 && b > 0 && Number.isInteger(a) && Number.isInteger(b)) {
        while (b) [a, b] = [b, a % b];
        const value = `${w / a}:${h / a}`;
        if (![...ratio.options].some(option => option.value === value)) ratio.add(new Option(value, value));
        ratio.value = value;
      }
    }
    syncSize();
    dimensions.addEventListener('input', () => { syncSize(); changed(); });
    const epoch = session().epoch, userId = session().user?.id;
    const cachedConfig = userId && configCache.epoch === epoch ? configCache.data : null;
    let config = cachedConfig, configError = '', error = '', videoError = '', loading = !!userId && !cachedConfig;
    let previousVideoRatioKey = '', previousImageRatioKey = '', previousCountKey = '';
    const current = () => form.isConnected && session().epoch === epoch;
    const modelsFor = kind => kind === 'video' ? (config?.videoModels || []) : (config?.models || []);
    const selectedModel = () => modelsFor(type.value).find(model => model.id === modelSelect.value);
    function syncImageRatioOptions(model) {
      const allowed = model?.ratios?.length ? model.ratios : presets.map(([value]) => value);
      const allowCustom = !model || model.customSize !== false;
      const nextKey = `${allowed.join(',')}|${allowCustom}`;
      if (nextKey === previousImageRatioKey) return;
      previousImageRatioKey = nextKey;
      const prevValue = imageRatio.value;
      const allowedOptions = presets.filter(([value]) => allowed.includes(value))
        .map(([value, [, , label]]) => `<option value="${escape(value)}">${escape(value)} · ${label}</option>`).join('');
      imageRatio.innerHTML = allowedOptions + (allowCustom ? '<option value="custom">自定义尺寸</option>' : '');
      const keep = (prevValue === 'custom' && allowCustom) || allowed.includes(prevValue);
      imageRatio.value = keep ? prevValue : (allowed[0] || (allowCustom ? 'custom' : ''));
      syncSize();
    }
    function render() {
      if (!current()) return;
      const image = type.value === 'image';
      const model = selectedModel();
      const videoEnabled = !image && !!config?.videoAvailable && !!model;
      // 参考图上限跟随所选模型的后台配置；模型未知时不设上限，由服务端最终校验。
      if (!model) delete form.dataset.maxReferences;
      else form.dataset.maxReferences = String(model.references ? model.maxReferences : 0);
      limits?.();
      const busy = running.has(userId);
      dimensions.hidden = !image; ratio.closest('.field').hidden = image;
      countField.hidden = videoEnabled;
      count.disabled = false;
      if (image) syncImageRatioOptions(model);
      if (model) {
        const nextCountKey = `${model.minCount}-${model.maxCount}`;
        if (nextCountKey !== previousCountKey) {
          previousCountKey = nextCountKey;
          const prevCount = Number(count.value);
          const counts = [];
          for (let value = model.minCount; value <= model.maxCount; value++) counts.push(value);
          count.innerHTML = counts.map(value => `<option value="${value}">${value}</option>`).join('');
          count.value = String(counts.includes(prevCount) ? prevCount : model.minCount);
        }
      } else {
        previousCountKey = '';
      }
      ratioHelp.textContent = model
        ? `来源「${model.sourceName}」· ${model.references ? `最多 ${model.maxReferences} 张参考图` : '不支持参考图'}${model.customSize ? ' · 支持自定义尺寸' : ' · 仅支持所列比例'}。`
        : '请选择可用模型。';
      duration.closest('.field').hidden = !videoEnabled;
      negative.hidden = videoEnabled;
      prompt.maxLength = videoEnabled ? 2000 : 8000;
      form.querySelector('#creative-length').textContent = prompt.value.length + ' / ' + prompt.maxLength;
      description.textContent = image ? '描述你的画面，生成图片并保存到私有记录。' : videoEnabled ? '描述你的画面，生成视频并保存到私有记录。' : '保存视频提示词和参考图。';
      const nextVideoRatioKey = videoEnabled && model ? `${model.id}:${(model.ratios || []).join(',')}` : '';
      if (nextVideoRatioKey !== previousVideoRatioKey) {
        const allowed = videoEnabled && model ? model.ratios : null;
        ratio.innerHTML = allowed ? allowed.map(value => `<option value="${escape(value)}">${escape(value)}</option>`).join('') : draftRatios;
        if (allowed && !allowed.includes(videoRatio)) videoRatio = allowed[0];
        if (image) syncSize();
        previousVideoRatioKey = nextVideoRatioKey;
      }
      if (videoEnabled) ratio.value = videoRatio;
      status.classList.toggle('has-error', !!(configError || (image ? error : videoError)));
      button.disabled = busy || loading || !!userId && (image ? !config?.available || !modelSelect.value : !videoEnabled);
      button.title = '';
      button.textContent = image ? busy ? '正在生成图片…' : userId ? '生成图片' : '登录后生成图片' : busy ? '正在提交视频…' : userId ? '生成视频' : '登录后生成视频';
      if (!image) {
        if (!userId) { status.textContent = '登录后可使用视频生成服务，生成结果仅当前账号可见。'; return; }
        status.textContent = videoError || configError || (loading ? '正在读取视频配置…' : videoEnabled ? busy ? '正在提交视频任务…' : '任务进度可在生成记录查看。' : '视频服务尚未启用，请联系管理员。');
        return;
      }
      if (!userId) { status.textContent = '登录后可使用生图服务，生成结果仅当前账号可见。'; return; }
      if (loading) { status.textContent = '正在读取生图配置…'; return; }
      if (error || configError) { status.textContent = error || configError; return; }
      if (busy) { status.textContent = '图片生成中，可关闭窗口；完成后会保存在生成记录。请勿重复提交。'; return; }
      status.textContent = config?.available ? '生图服务已配置。参考图仅用于生成，不会自动投稿。' : '生图服务尚未配置，请联系管理员。';
      if (session().user?.role === 'admin') {
        const settings = document.createElement('button'); settings.type = 'button'; settings.className = 'generation-settings-link'; settings.textContent = '配置生图服务'; settings.addEventListener('click', openSettings); status.appendChild(settings);
      }
    }
    function fillModels({ preserveCurrent = false } = {}) {
      if (!config) return;
      const currentModel = preserveCurrent ? modelSelect.value : '';
      const currentDuration = preserveCurrent ? duration.value : undefined;
      const list = modelsFor(type.value);
      const preferred = type.value === 'video' ? config.videoDefaultModel : config.defaultModel;
      const options = list.map(model => `<option value="${escape(model.id)}" data-model-id="${escape(model.id)}">${escape(model.name)} · ${escape(model.sourceName)}</option>`).join('');
      modelSelect.innerHTML = options || '<option value="">暂无可用模型</option>';
      const keepCurrent = currentModel && list.some(model => model.id === currentModel);
      const saved = list.find(model => model.id === draft.modelId);
      modelSelect.value = keepCurrent ? currentModel : saved ? saved.id : (list.some(model => model.id === preferred) ? preferred : (list[0]?.id || ''));
      if (type.value === 'video') fillDurations(currentDuration ?? draft.requestedDuration);
    }
    // 目标时长完全由所选模型的后台配置决定，切换模型时同步重建选项。
    function fillDurations(preferred) {
      const model = selectedModel();
      const options = model?.durations?.length ? model.durations : Array.from(
        { length: (model?.maxDuration ?? 0) - (model?.minDuration ?? 0) + 1 },
        (_, index) => (model?.minDuration ?? 0) + index).filter(seconds => seconds > 0);
      const wanted = Number(preferred ?? duration.value);
      duration.innerHTML = options.map(seconds => `<option value="${seconds}">${seconds} 秒</option>`).join('');
      duration.value = String(options.includes(wanted) ? wanted : (options[0] ?? ''));
    }
    type.addEventListener('change', () => { videoError = ''; fillModels(); syncSize(); render(); });
    modelSelect.addEventListener('change', () => { if (type.value === 'video') fillDurations(); render(); });
    refreshCreator = render;
    if (config) fillModels();
    render();
    let lastVideoRequest, lastImageRequest;
    button.addEventListener('click', async () => {
      if (!userId) { login(); return; }
      if (running.has(userId) || !form.reportValidity()) return;
      const data = getCreative();
      if (!data.prompt) { status.textContent = '先写下一段提示词。'; return; }
      const referenceSnapshot = references().slice();
      const video = data.type === 'video';
      const model = selectedModel();
      if (video && (!config?.videoAvailable || data.prompt.length > 2000)) {
        videoError = '视频生成需要已启用的服务，提示词最多 2,000 字符。'; render(); return;
      }
      if (!model) { const message = '请先选择可用的生成模型。'; if (video) videoError = message; else error = message; render(); return; }
      const maxRefs = model.references ? model.maxReferences : 0;
      if (referenceSnapshot.length > maxRefs) {
        const message = maxRefs > 0 ? `当前模型最多支持 ${maxRefs} 张参考图，请先移除多余参考图。` : '当前模型不支持参考图，请先移除参考图。';
        if (video) videoError = message; else error = message;
        render(); return;
      }
      running.add(userId); error = ''; videoError = ''; render();
      // Capture local Files before closing the creator revokes its preview URLs.
      try {
        const files = await Promise.all(referenceSnapshot.map(async ref => {
          if (ref.file) return ref.file;
          const raw = String(ref.url || '');
          const url = raw.startsWith('/') && appPath !== '/' && !raw.startsWith(appPath)
            ? new URL(appPath + raw.slice(1), location.origin)
            : new URL(raw, location.origin + appPath);
          if (url.origin !== location.origin || !url.pathname.startsWith(appPath) ||
            !/^(assets|media|generation-media)\//.test(url.pathname.slice(appPath.length))) throw new Error('参考图地址不受支持。');
          const response = await fetch(url, { cache: 'no-store' });
          if (!response.ok) throw new Error('参考图无法读取或无权访问，请重新添加。');
          return new File([await response.blob()], ref.name || '参考图', { type: response.headers.get('content-type')?.split(';')[0] || '' });
        }));
        if (session().epoch !== epoch) return;
        const payload = new FormData();
        let metadata = data, requestId = crypto.randomUUID();
        if (video) {
          if (files.reduce((total, file) => total + file.size, 0) > 28 * 1024 ** 2) throw new Error('视频参考图合计不能超过 28 MiB。');
          metadata = { title: data.title, prompt: data.prompt, category: data.category, ratio: data.ratio, duration: data.requestedDuration, modelId: model.id };
          const fingerprint = JSON.stringify([metadata, referenceSnapshot.map(ref => ref.url)]);
          if (lastVideoRequest?.fingerprint === fingerprint) requestId = lastVideoRequest.requestId;
          else lastVideoRequest = { fingerprint, requestId };
        } else {
          metadata = { ...data, modelId: model.id, count: Number(count.value) };
          const fingerprint = JSON.stringify([metadata, referenceSnapshot.map(ref => ref.url)]);
          if (lastImageRequest?.fingerprint === fingerprint) requestId = lastImageRequest.requestId;
          else lastImageRequest = { fingerprint, requestId };
        }
        payload.set('metadata', JSON.stringify({ ...metadata, requestId }));
        for (const file of files) payload.append('files', file);
        const response = await fetch(video ? '/api/video-jobs' : '/api/generations', { method: 'POST', body: payload });
        const contentType = response.headers.get('content-type') || '';
        let result = contentType.includes('application/json') ? await response.json().catch(() => null) : null;
        if (!response.ok) {
          if (response.status < 500) {
            if (video) lastVideoRequest = null; else lastImageRequest = null;
          }
          throw new Error(result?.error || `生成失败（HTTP ${response.status}），请稍后再试。`);
        }
        if (!result) throw new Error('生成服务返回了无法识别的结果，请稍后再试。');
        while (!video && result.job && session().epoch === epoch) {
          if (result.job.status === 'failed') {
            lastImageRequest = null;
            throw new Error(result.job.error || '生图失败。');
          }
          if (result.job.status === 'submission_unknown') {
            lastImageRequest = null;
            throw new Error(result.job.error || '提交结果待确认，请先在生成记录核对，避免重复生成。');
          }
          await new Promise(resolve => setTimeout(resolve, 3000));
          if (session().epoch !== epoch) return;
          result = await request(`/api/generation-tasks/${requestId}`, { signal: AbortSignal.timeout(15000) });
        }
        if (session().epoch !== epoch) return;
        const show = form.isConnected && document.querySelector('#creator').open;
        if (video) { lastVideoRequest = null; videoAccepted(result.job, show); }
        else { lastImageRequest = null; completed(result.generation, show); }
      } catch (failure) {
        if (session().epoch === epoch) {
          const message = failure.message || '生成请求中断，请先检查生成记录，避免重复生成。';
          if (video) videoError = message; else error = message;
          if (!current()) toast(message);
        }
      } finally { running.delete(userId); refreshCreator?.(); }
    });
    if (userId) {
      const catalogueSnapshot = data => data ? JSON.stringify({
        available: data.available, models: data.models, defaultModel: data.defaultModel,
        videoAvailable: data.videoAvailable, videoModels: data.videoModels, videoDefaultModel: data.videoDefaultModel
      }) : '';
      const prevJson = catalogueSnapshot(cachedConfig);
      void fetchConfig({ force: Boolean(cachedConfig) }).then(result => {
        if (!current()) return;
        const nextJson = catalogueSnapshot(result);
        config = result;
        if (!cachedConfig || nextJson !== prevJson) {
          fillModels({ preserveCurrent: Boolean(cachedConfig) });
          loading = false;
          render();
        }
      }).catch(failure => {
        if (!current() || cachedConfig) return;
        configError = failure.message;
        loading = false;
        render();
      });
    }
  }
  return { openAccess, openSettings, openVideoSettings: openSettings, attachCreator, prefetchConfig, prefetchSources, invalidateConfig, invalidateSources };
}
