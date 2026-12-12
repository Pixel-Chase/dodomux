import {
  MAX_TASK_MESSAGE_CHARS,
  type CodexTask,
  type TaskDecision,
  type TaskMessage,
  type TaskPrompt,
  type TaskQuestion,
} from '../../../shared/codex-tasks.js';

import { extractCodexToolImageRefs, extractCodexUserImageRefs } from './images.js';
import { skillMention, SKILL_REFERENCE } from './skills.js';

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => (value && typeof value === 'object' ? (value as Fields) : {});
const string = (value: unknown) => (typeof value === 'string' ? value : '');
const array = (value: unknown) => (Array.isArray(value) ? value : []);
const clip = (value: string) => value.slice(0, MAX_TASK_MESSAGE_CHARS);

export function taskSummary(raw: Fields): CodexTask | null {
  const status = fields(raw.status);
  if (
    raw.ephemeral ||
    raw.parentThreadId ||
    raw.attachedToThreadId ||
    fields(raw.source).subAgent ||
    !['idle', 'active', 'systemError', 'notLoaded'].includes(string(status.type))
  )
    return null;
  const flags = array(status.activeFlags);
  const model = string(raw.model).trim();
  const reasoningEffort = string(raw.reasoningEffort).trim();
  return {
    id: string(raw.id),
    title: (string(raw.name) || string(raw.preview)).slice(0, 180),
    cwd: string(raw.cwd),
    projectId: string(raw.projectId) || undefined,
    unloaded: status.type === 'notLoaded',
    updatedAt: Number(raw.updatedAt) || 0,
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    status:
      status.type === 'active' ? (flags.length ? 'WAIT' : 'RUN') : status.type === 'systemError' ? 'ERROR' : 'READY',
  };
}

export function taskMessage(turnId: string, item: Fields): TaskMessage | null {
  const base: TaskMessage = {
    id: turnId + '/' + item.id,
    kind: 'text',
    role: 'assistant',
    content: '',
    timestamp: typeof item.startedAtMs === 'number' ? new Date(item.startedAtMs).toISOString() : '',
  };
  let text: string;
  switch (item.type) {
    case 'userMessage': {
      const parts = array(item.content).map(fields);
      base.role = 'user';
      text = parts.filter(p => p.type !== 'skill').map(p => string(p.text) || string(p.name)).filter(Boolean).join('\n');
      for (const skill of parts.filter(p => p.type === 'skill')) {
        const name = string(skill.name);
        if (!name) continue;
        const token = '$' + name;
        if (typeof skill.path === 'string') text = text.replaceAll(skillMention({ name, path: skill.path }), () => token);
        if (!text.match(SKILL_REFERENCE)?.includes(token)) text = [text, token].filter(Boolean).join('\n');
      }
      base.imageCount = parts.filter((p) => p.type === 'image' || p.type === 'localImage').length;
      const userImages = extractCodexUserImageRefs(item);
      if (userImages.length > 0) base.userImages = userImages;
      break;
    }
    case 'reasoning':
      base.kind = 'thinking';
      text = array(item.summary).map(string).join('\n');
      break;
    case 'agentMessage': {
      const questions = array(item.questions).map((q) => {
        const { title, options } = fields(q);
        return [string(title), ...array(options).map((o) => '- ' + string(o))].join('\n');
      });
      text = [string(item.text), ...questions].filter(Boolean).join('\n\n');
      break;
    }
    case 'plan':
      text = string(item.text);
      break;
    case 'functionCallOutput': {
      const images = extractCodexToolImageRefs(item);
      if (!images.length) return null;
      return {
        ...base, role: 'tool', kind: 'tool', toolName: string(item.name),
        toolId: base.id, toolResult: { content: '', isError: false, truncated: false },
        toolImages: images.map(image => ({ ...image, recorded: true })), imageCount: images.length,
      };
    }
    case 'imageView': {
      const viewPath = string(item.path);
      base.role = 'tool';
      base.kind = 'tool';
      base.toolName = 'view_image';
      base.toolSummary = clip(viewPath || 'view_image');
      base.toolResult = { content: clip(viewPath), isError: false, truncated: viewPath.length > MAX_TASK_MESSAGE_CHARS };
      const toolImages = extractCodexToolImageRefs(item);
      if (toolImages.length > 0) {
        base.imageCount = toolImages.length;
        base.toolId = base.id;
        base.toolImages = toolImages;
      }
      return base;
    }
    case 'imageGeneration': {
      base.role = 'tool';
      base.kind = 'tool';
      base.toolName = 'image_generation';
      base.toolSummary = clip(string(item.revisedPrompt) || string(item.savedPath) || 'image_generation');
      const status = string(item.status);
      if (status && !['completed', 'failed', 'declined'].includes(status)) return base;
      const failureMsg = string(fields(item.failure).message);
      const outText = failureMsg || string(item.revisedPrompt) || string(item.savedPath);
      const toolImages = extractCodexToolImageRefs(item);
      if (toolImages.length > 0) {
        base.imageCount = toolImages.length;
        base.toolId = base.id;
        base.toolImages = toolImages;
      }
      base.toolResult = {
        content: clip(outText),
        isError: Boolean(item.failure) || (Boolean(status) && status !== 'completed'),
        truncated: outText.length > MAX_TASK_MESSAGE_CHARS,
      };
      return base;
    }
    case 'commandExecution':
    case 'fileChange':
    case 'mcpToolCall': {
      base.role = 'tool';
      base.kind = 'tool';
      base.toolName = string(item.tool) || string(item.type);
      base.toolSummary = clip(
        string(item.command) ||
          array(item.changes)
            .map((change) => string(fields(change).path))
            .join('\n') ||
          base.toolName,
      );
      if (!['completed', 'failed', 'declined'].includes(string(item.status))) return base;
      const result = fields(item.result);
      base.imageCount = array(result.content).map(fields).filter(part => part.type === 'image').length;
      const toolImages = extractCodexToolImageRefs(item);
      if (toolImages.length > 0) {
        base.toolId = base.id;
        base.toolImages = toolImages;
      }
      text = string(item.aggregatedOutput) || string(fields(item.error).message);
      base.toolResult = {
        content: clip(text),
        isError: item.status !== 'completed' || result.isError === true ||
          (typeof item.exitCode === 'number' && item.exitCode !== 0),
        truncated: text.length > MAX_TASK_MESSAGE_CHARS,
      };
      return base;
    }
    default:
      return null;
  }
  return text || base.imageCount ? { ...base, content: clip(text), truncated: text.length > MAX_TASK_MESSAGE_CHARS } : null;
}

export function taskPrompt(token: string, method: string, params: Fields): TaskPrompt {
  const unsupported = { token, kind: 'unsupported' } as const;
  if (method === 'item/tool/requestUserInput') {
    const questions: TaskQuestion[] = [];
    for (const q of array(params.questions).map(fields)) {
      if (q.isSecret || !string(q.id) || !string(q.question)) return unsupported;
      const options = array(q.options).map((o) => ({
        label: string(fields(o).label),
        description: string(fields(o).description),
      }));
      questions.push({
        id: string(q.id),
        question: string(q.question),
        options,
        freeText: q.isOther === true || !options.length,
      });
    }
    return questions.length ? { token, kind: 'questions', questions } : unsupported;
  }

  if (method === 'item/permissions/requestApproval') {
    const requested = fields(params.permissions);
    if (Object.keys(requested).some((key) => !['fileSystem', 'network'].includes(key))) return unsupported;
    const permissions = Object.fromEntries(Object.entries(requested).filter(([, value]) => !!value));
    if (!Object.keys(permissions).length) return unsupported;
    const description = [params.reason, params.cwd, JSON.stringify(permissions, null, 2)]
      .filter(Boolean)
      .join('\n\n');
    return { token, kind: 'permissions', description, permissions, choices: ['accept', 'decline'] };
  }

  let kind: 'command' | 'file';
  let description: string;
  if (
    method === 'item/commandExecution/requestApproval' &&
    string(params.command) &&
    (!params.kind || params.kind === 'command')
  ) {
    kind = 'command';
    description = [
      params.command,
      params.cwd,
      params.reason,
      ...[params.networkApprovalContext, params.additionalPermissions]
        .filter(Boolean)
        .map((value) => JSON.stringify(value, null, 2)),
    ]
      .filter(Boolean)
      .join('\n\n');
  } else if (method === 'item/fileChange/requestApproval' && (params.reason || params.grantRoot)) {
    kind = 'file';
    description = [params.grantRoot, params.reason].filter(Boolean).join('\n\n');
  } else return unsupported;
  const options = Array.isArray(params.availableDecisions) ? params.availableDecisions : ['accept', 'decline'];
  const choices = options.filter((d): d is TaskDecision => d === 'accept' || d === 'decline' || d === 'cancel');
  return choices.length ? { token, kind, choices, description } : unsupported;
}

export function taskResponse(prompt: TaskPrompt, answer: unknown): Fields | null {
  if (prompt.kind === 'unsupported') return null;
  if (prompt.kind !== 'questions') {
    if (!prompt.choices.some((c) => c === answer)) return null;
    if (prompt.kind === 'permissions')
      return { permissions: answer === 'accept' ? prompt.permissions : {}, scope: 'turn' };
    return { decision: answer };
  }
  const submitted = fields(answer);
  const answers: Record<string, { answers: string[] }> = Object.create(null);
  for (const q of prompt.questions) {
    const value = string(submitted[q.id]);
    if (!value.trim() || value.length > 8000 || (!q.freeText && !q.options.some((o) => o.label === value)))
      return null;
    answers[q.id] = { answers: [value] };
  }
  return { answers };
}
