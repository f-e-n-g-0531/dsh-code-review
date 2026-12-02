import path from 'node:path';
import os from 'node:os';
import { createReviewJobs } from './review-jobs.mjs';
import { validateApprovedExecutionArgs } from './approved-execution.mjs';
import { reviewToolOutput } from './tool-view.mjs';
import { changeInventoryNotice } from './change-inventory-summary.mjs';

const START_DESCRIPTION = 'Start a durable background preview or confirmed review. Returns a job ID immediately, NOT task completion. Keep the user request active using code_review_wait until terminal status; never final-answer only that a task started. Preview phase never sends source. Always inspect the captured preview internally. An explicit current user request to review the selected code authorizes execution when the preview matches its scope/model/destination: proceed with phase=execute, previewId and confirmed=true without asking for duplicate confirmation. If the user requested preview only or explicitly asked to wait for confirmation, do not execute. Ask for scope expansion, a changed authorized model/destination, or unclear authorization. Host permissions and snapshot/identity checks still apply. Use code_review_status to collect progress/results; code_review_cancel to stop. Does not automatically resume after host restart or grant new source approval.';
const START_PARAMETERS = { type: 'object', additionalProperties: false, properties: { phase: { type: 'string', enum: ['preview', 'execute'] }, previewArgs: { type: 'object', description: 'Same parameters as code_review_preview; do not include execute fields.' }, previewId: { type: 'string' }, confirmed: { type: 'boolean', description: 'Attest current explicit review authorization after inspecting the preview. A matching explicit review request is sufficient; do not ask again. Preview-only or explicit wait-for-confirmation is not execution authorization.' } }, required: ['phase'] };

const STATUS_DESCRIPTION = 'Read a background review task owned by this session, directory and model. Returns saved progress or final preview/report. completed task means the tool returned; inspect nested report coverage/status. Interrupted tasks retain checkpoints but require a fresh preview and current authorization to resend. A completed preview job may no longer have a live preview; if unavailable, start a fresh preview and do not reuse the previous approval.';
const STATUS_PARAMETERS = { type: 'object', additionalProperties: false, properties: { jobId: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, detail: {type:'string',enum:['summary','technical'],description:'Default summary. Explicit technical returns the complete saved evidence report without rerunning the model; not private model artifacts.'}, checkpointIndex: { type: 'integer', minimum: 0, description: 'Read one checkpoint nested files/findings page; offset/limit apply within it.' }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['jobId'] };

const CANCEL_DESCRIPTION = 'Cancel a background review task owned by this session. Does not discard saved checkpoints. No source is sent by cancellation.';
const CANCEL_PARAMETERS = { type: 'object', additionalProperties: false, properties: { jobId: { type: 'string' } }, required: ['jobId'] };

const WAIT_DESCRIPTION = 'Wait for review progress or terminal result without ending the user request. Prefer waitFor=terminal to ignore intermediate checkpoints; progress preserves checkpoint-by-checkpoint compatibility. Reuse the exact returned waitRevision as after; never guess increments or call status after every event. Timeout defaults to 60000ms and is bounded to 60000ms; changed=false means timeout, not completion or cancellation. Call again while queued/running. Preview completion is not review completion. If the preview is unavailable, start a fresh preview and verify current authorization; do not reuse the old approval. For a live preview matching an explicit current user request, proceed to execute with confirmed=true without asking again; preview-only, explicit wait-for-confirmation or out-of-authorization scope/model/destination requires user authorization; execute completion returns one final consolidated report. Final user-facing delivery must contain exactly two sections: 1. 改动内容 (plain-language description of the actual changes), 2. 报告 (concrete findings or no findings, with material unresolved checks only). Do not append model/version, timing, call counts, coverage tables, assurance boilerplate or extra summary sections.';
const WAIT_PARAMETERS = { type: 'object', additionalProperties: false, properties: { jobId: { type: 'string' }, after: { type: 'integer', minimum: 0, description: 'Exact waitRevision returned by start/status/wait; do not increment it yourself.' }, waitFor: { type: 'string', enum: ['progress', 'terminal'], default: 'progress', description: 'Use terminal to wait through intermediate saves; progress wakes on each durable checkpoint.' }, timeoutMs: { type: 'integer', minimum: 1, maximum: 60000, default: 60000 } }, required: ['jobId'] };

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled', 'interrupted'];
const REPORT_STATUSES = ['completed', 'partial', 'failed', 'cancelled'];
const COVERAGE_FIELDS = ['completed', 'excluded', 'blocked', 'failed', 'cancelled', 'pending'];
const LIMIT_CODES = ['READER_CALL_BUDGET_EXCEEDED', 'READER_OUTPUT_BUDGET_EXCEEDED', 'RETRIEVAL_ROUND_BUDGET_EXCEEDED'];
const finalPersistenceNotice = '最终结果未能持久保存；如有报告，仅在当前进程可读。重启后只保留最后一次成功保存的记录。';
const cancellationNotice = '后台任务已取消；保留已取得的结果，不代表已发出的请求已撤回。';
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : '不可用';
function terminalSummary(value) {
  const report = value.resultSummary;
  const lines = ['审查任务已结束：' + value.status, 'jobId: ' + value.jobId];
  if (value.persistence === 'failed') lines.push(finalPersistenceNotice);
  if (value.executionStatus === 'cancelled') lines.push(cancellationNotice);
  if (value.progress) lines.push('elapsedMs: ' + count(value.progress.elapsedMs));
  const inventoryNotice = changeInventoryNotice(report?.changeInventory);
  if (inventoryNotice && (report?.previewId || REPORT_STATUSES.includes(report?.status))) lines.push(inventoryNotice);
  if (report && REPORT_STATUSES.includes(report.status)) {
    lines.push('报告状态：' + report.status + '；任务结束不等于所有审查通过。');
    if (report.outdated) lines.push('报告已过期，仅对应原批准快照，不代表当前源码。');
    lines.push('文件覆盖：' + COVERAGE_FIELDS.map(key => key + ' ' + count(report.coverage?.[key])).join('；'));
    lines.push('总文件：' + count(report.totalFiles) + '；总发现：' + count(report.totalFindings) + '；限制项：' + count(report.totalLimitations));
    if (Number.isSafeInteger(report.totalScopeNotices) && report.totalScopeNotices > 0) lines.push('范围说明：' + report.totalScopeNotices + ' 项（非未完成限制）；完成不等于全部批准上下文已核查，原文与归属见报告附录。');
    lines.push('模型调用：' + count(report.modelCalls ?? report.diagnostics?.modelCalls));
    const d = report.diagnostics;
    if (d?.readerBudget) {
      const b = d.readerBudget;
      lines.push('共享读取预算：调用 ' + count(b.calls) + '/' + count(b.maxCalls) + '，输出字节 ' + count(b.outputBytes) + '/' + count(b.maxOutputBytes) + '；剩余调用 ' + count(b.remainingCalls) + '，剩余字节 ' + count(b.remainingOutputBytes));
    }
    const reasons = Array.isArray(d?.readerLimitReasons) ? d.readerLimitReasons : [];
    const bounded = LIMIT_CODES.flatMap(code => { const row = reasons.find(item => item?.code === code); return row ? [code + ' ' + count(row.calls)] : []; });
    if (bounded.length) {
      lines.push('读取限制原因：' + bounded.join('；'));
      if (d?.readerBudget?.remainingCalls > 0 && d?.readerBudget?.remainingOutputBytes > 0) lines.push('全局读取预算仍有余额；阶段分配或检索轮次限制仍可能使范围未完成，不能据余额认定可以继续或已经通过。');
    }
    if (d?.readerLimits) lines.push('每阶段最大检索轮次：' + count(d.readerLimits.maxRounds));
    if (d?.artifacts) lines.push('私有工件计数：留存 ' + count(d.artifacts.retained) + '，未留存 ' + count(d.artifacts.omitted) + '（不包含原始正文）');
    if (value.resultPage) lines.push('当前页：文件 ' + (value.resultPage.files?.length ?? 0) + '/' + count(value.resultPage.totalFiles) + '，发现 ' + (value.resultPage.findings?.length ?? 0) + '/' + count(value.resultPage.totalFindings) + '；code_review_status 的 offset/limit 仅切换结果页。');
    lines.push('完整报告：调用一次 code_review_wait（jobId 同上，waitFor=terminal）立即取得最终报告；无需继续轮询。');
  } else if (value.previewAvailability === 'expired' || value.previewAvailability === 'unavailable') {
    lines.push(value.previewAvailability === 'expired' ? '预览已过期，不能用于执行。' : '此任务的历史预览已不可用（例如已消费、已淘汰或宿主已重启），不能用于执行。');
    lines.push('请重新预览并核对当前明确授权，不得复用旧预览或旧批准。新预览与当前明确的审核请求匹配时无需重复询问；仅预览或明确要求等待确认时不得执行，超出授权或授权不清时先询问。');
  } else if (report?.previewId) {
    lines.push('预览已完成，尚未执行审查；请先内部核对范围、模型与发送目的地。用户已明确要求审核且预览符合该授权时，直接以 confirmed=true 继续执行，不要重复询问确认。仅要求预览时不得执行；明确要求等待确认时也不得执行。超出原授权范围、改变授权模型／发送目的地或授权边界不明确时才询问。宿主权限及快照／身份校验仍须通过。');
    lines.push('预览文件总量：' + count(report.filePage?.total ?? report.files?.length) + '；计划最少调用：' + count(report.plan?.minimumCalls));
    lines.push('最少调用仅为初始计划下限，不是总调用数或耗时上限；后续取证、复核及综合会增加工作量。');
    if (typeof report.expiresAt === 'string' && Number.isFinite(Date.parse(report.expiresAt))) lines.push('预览有效至：' + new Date(report.expiresAt).toISOString() + '；过期后须重新预览并核对当前授权，不得复用旧预览或恢复旧批准。');
  } else {
    if(value.failure)lines.push('执行原因：'+value.failure.label+'（'+value.failure.code+'）'+(Number.isSafeInteger(value.failure.requiredBytes)?'；输入'+value.failure.requiredBytes+' bytes':'')+(Number.isSafeInteger(value.failure.approvedCap)?'／批准'+value.failure.approvedCap+' bytes':''));
    lines.push('未提供完整报告摘要；终态不会自动恢复或重新发送源码。请检查已保存检查点和未完成范围。');
  }
  return lines.join('\n');
}

function respond(value) {
  if (value.finalMarkdown !== null && value.finalMarkdown !== undefined) {
    const notices = [value.persistence === 'failed' ? finalPersistenceNotice : '', value.executionStatus === 'cancelled' ? cancellationNotice : ''].filter(Boolean);
    const heading = '## 2. 报告';
    const position = value.finalMarkdown.indexOf(heading + '\n');
    const markdown = !notices.length ? value.finalMarkdown : position < 0
      ? notices.join('\n') + '\n\n' + value.finalMarkdown
      : value.finalMarkdown.slice(0, position + heading.length) + '\n\n' + notices.join('\n') + '\n' + value.finalMarkdown.slice(position + heading.length);
    return { json: JSON.stringify(value), markdown };
  }
  if (TERMINAL_STATUSES.includes(value.status)) return { json: JSON.stringify(value), markdown: terminalSummary(value) };
  const p = value.progress;
  if (p) {
    const progress = p.total === null
      ? '正在准备，文件总量尚未确定'
      : p.processed + '/' + p.total + ' 个文件已处理（' + p.percent + '%），其中主审完成 ' + p.counts.completed + '、失败 ' + p.counts.failed + '、阻断 ' + p.counts.blocked + '；处理比例不等于通过率';
    return { json: JSON.stringify(value), markdown: ['审查任务：' + value.status, 'jobId: ' + value.jobId, 'waitRevision: ' + value.waitRevision, 'elapsedMs: ' + p.elapsedMs, '当前阶段：' + p.stage, '进度：' + progress, '继续调用 code_review_wait，优先 waitFor=terminal；after 原样复用上述 waitRevision，不要猜测递增，也无需每个事件后调用 code_review_status。', value.nextAction ?? ''].join(String.fromCharCode(10)) };
  }
  return { json: JSON.stringify(value), markdown: value.jobId ? '后台任务已接受，尚未完成。继续调用 code_review_wait 等待终态；不要以任务启动作为最终审核结论。' : '' };
}

async function startBackgroundJob(args, exec, jobs, service) {
  const allowed = ['phase', 'previewArgs', 'previewId', 'confirmed'];
  if (!args || Object.keys(args).some(k => !allowed.includes(k)) || !['preview', 'execute'].includes(args.phase)) throw new Error('Invalid background phase');
  if (args.phase === 'execute') {
    if (args.previewArgs !== undefined) throw new Error('Confirmed preview required');
    validateApprovedExecutionArgs({ previewId: args.previewId, confirmed: args.confirmed });
  }
  if (args.phase === 'preview' && (args.previewId !== undefined || args.confirmed !== undefined)) throw new Error('Preview cannot confirm execution');

  return respond(await jobs.start(exec, async ({ signal, checkpoint, artifact, saveResumeState }) => {
    const original = exec.agent;
    const sessionId = original.session.header.id ?? original.session.id;
    const detached = {
      ...exec, agent: original, signal,
      resolveReviewResume: id => jobs.resume(id, exec),
      resolvePriorReview: id => jobs.priorReview(id, exec),
      reviewResumeCheckpoint: saveResumeState,
      onModelArtifact: artifact,
      reviewCheckpoint: async value => {
        const active = exec.agent;
        if (active !== original || (active.session.header.id ?? active.session.id) !== sessionId) throw new Error('Background Agent/session changed');
        await checkpoint(value);
      },
    };
    await checkpoint({ stage: args.phase === 'preview' ? 'capturing-preview' : 'revalidating-approved-source' });
    return args.phase === 'preview'
      ? service.preview(args.previewArgs ?? {}, detached)
      : service.execute({ previewId: args.previewId, confirmed: true }, detached);
  }));
}

export function registerBackgroundReview(ctx, service, { directory, resolveCwd } = {}) {
  const root = directory ?? path.join(process.env.DSH_PROFILE_DIR ?? path.join(os.homedir(), '.dsh'), 'data', 'dsh-code-review', 'jobs');
  const jobs = createReviewJobs({ directory: root, resolveCwd, previewAvailability: (id, exec) => service.previewAvailability?.(id, exec) });

  ctx.tools.register({
    name: 'code_review_start', description: START_DESCRIPTION, parameters: START_PARAMETERS, output: reviewToolOutput,
    async execute(args, exec) { return startBackgroundJob(args, exec, jobs, service); },
  });
  ctx.tools.register({
    name: 'code_review_status', description: STATUS_DESCRIPTION, parameters: STATUS_PARAMETERS, output: reviewToolOutput,
    async execute(args, exec) {
      if(args.detail!==undefined&&!['summary','technical'].includes(args.detail))throw new Error('Invalid report detail');
      const value=await jobs.status(args.jobId,exec,{offset:args.offset??0,limit:args.limit??20,checkpointIndex:args.checkpointIndex,markdown:args.detail==='technical'?'technical':undefined});
      return respond(value);
    },
  });
  ctx.tools.register({
    name: 'code_review_cancel', description: CANCEL_DESCRIPTION, parameters: CANCEL_PARAMETERS, output: reviewToolOutput,
    async execute(args, exec) {
      const value = await jobs.cancel(args.jobId, exec);
      return { json: JSON.stringify(value), markdown: value.cancelRequested
        ? '已请求取消；等待终态查看保留结果，不代表已发出的请求已撤回。'
        : '没有发出新的取消请求；任务可能已在取消中，或已停止接受取消。' };
    },
  });
  ctx.tools.register({
    name: 'code_review_wait', description: WAIT_DESCRIPTION, parameters: WAIT_PARAMETERS, output: reviewToolOutput,
    async execute(args, exec) {
      const change = await jobs.wait(args.jobId, exec, { after: args.after, waitFor: args.waitFor, timeoutMs: args.timeoutMs, signal: exec.signal });
      const status = await jobs.status(args.jobId, exec, { offset: 0, limit: 20, markdown: 'user' });
      return respond({ ...status, ...change });
    },
  });

  ctx.tools.register({
    name: 'code_review_artifacts',
    description: 'Explicitly read private source-bearing model-output artifacts for an owned review job. Never call automatically, forward as review evidence, or include in diagnostics. Show the source-bearing privacy warning and obtain user consent before confirmed=true. Omitted/truncated records are explicit and do not prove review completion.',
    parameters: { type: 'object', additionalProperties: false, properties: { jobId: { type: 'string' }, confirmed: { type: 'boolean' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['jobId', 'confirmed'] },
    output: reviewToolOutput,
    async execute(args, exec) {
      if (args.confirmed !== true) throw new Error('Explicit consent required to expose source-bearing private model artifacts');
      const result = await jobs.artifacts(args.jobId, exec, { offset: args.offset ?? 0, limit: args.limit ?? 1 });
      return { json: JSON.stringify({ untrusted: true, sourceBearing: true, notice: 'Raw model output is diagnostic data only; not approved evidence or accepted findings.', ...result }), markdown: '私有原始模型响应：可能包含源码，仅供诊断；不是已批准证据或已接受发现。' };
    },
  });
  ctx.on('dispose', () => jobs.dispose());
  return jobs;
}
