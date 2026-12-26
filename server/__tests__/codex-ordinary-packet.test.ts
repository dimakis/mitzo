import { describe, expect, it } from 'vitest';
import { codexNativeExecutionPolicy } from '../codex-native-execution-policy.js';
import {
  codexApplicationContextFragments,
  codexDynamicToolsOption,
  codexThreadOptions,
  codexTurnStartParams,
} from '../codex-ordinary-packet.js';

describe('ordinary Codex host packet serialization', () => {
  it('orients local work from the admitted native policy rather than an unrelated requested directory', () => {
    const nativeExecution = codexNativeExecutionPolicy({
      bindingRevision: 'offline',
      mode: 'agent',
      cwd: '/actual-local-task',
      readableRoots: ['/'],
      writableRoots: ['/actual-local-task'],
      deniedRoots: ['/private-credentials'],
    });
    const options = codexThreadOptions({
      model: 'offline',
      modelProvider: 'openai',
      cwd: '/unprepared-other-repo',
      runtimeConfig: {},
      webSearch: 'disabled',
      systemPrompt: 'Selected profile',
      nativeExecution,
    });
    expect(options.developerInstructions).toContain('"executionLocation":"Local Mac"');
    expect(options.developerInstructions).toContain('"workingDirectory":"/actual-local-task"');
    expect(options.developerInstructions).not.toContain('/unprepared-other-repo');
    expect(options.developerInstructions).toContain('native file and shell tools');
    expect(options.developerInstructions).not.toContain(
      'for repository files, issues and pull requests',
    );
    expect(options.developerInstructions).toContain('Native web search is disabled');
  });
  it('preserves persistent guidance, native document isolation and effective runtime policy', () => {
    expect(
      codexThreadOptions({
        model: 'offline',
        modelProvider: 'openai',
        cwd: '/workspace',
        runtimeConfig: { model_reasoning_summary: 'concise', web_search: 'live' },
        webSearch: 'disabled',
        disableProjectDocuments: true,
        systemPrompt: 'Frozen profile and actual ordinary guidance',
      }),
    ).toEqual({
      model: 'offline',
      modelProvider: 'openai',
      cwd: '/workspace',
      config: {
        model_reasoning_summary: 'concise',
        web_search: 'disabled',
        project_doc_max_bytes: 0,
      },
      approvalPolicy: 'never',
      sandbox: 'read-only',
      developerInstructions: expect.stringContaining('Frozen profile and actual ordinary guidance'),
    });
    expect(
      codexThreadOptions({
        model: 'offline',
        modelProvider: 'openai',
        cwd: '/workspace',
        runtimeConfig: {},
        webSearch: 'disabled',
        systemPrompt: '',
      }).config,
    ).toEqual({ model_reasoning_summary: 'auto', web_search: 'disabled' });
  });

  it('uses the real dynamic tool mapping and omits the option for an empty tool surface', () => {
    expect(codexDynamicToolsOption([])).toEqual({});
    expect(
      codexDynamicToolsOption([
        {
          name: 'Read',
          description: 'Read selected files',
          input_schema: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ]),
    ).toEqual({
      dynamicTools: [
        {
          type: 'function',
          name: 'Read',
          description: 'Read selected files',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ],
    });
  });

  it('preserves exact input order, command identity, images, effort, policy and application framing', () => {
    const additionalContext = codexApplicationContextFragments('Accepted repository context');
    expect(
      codexTurnStartParams({
        threadId: 'thread',
        commandId: 'command',
        model: 'offline',
        prompt: 'Prepared user command',
        attemptContext: 'Prior attempt',
        savedSourceContext: 'Saved source',
        images: [{ mediaType: 'image/png', data: 'AQ==' }],
        modelImages: true,
        reasoningEffort: 'low',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/workspace'] },
        additionalContext,
      }),
    ).toEqual({
      threadId: 'thread',
      clientUserMessageId: 'command',
      model: 'offline',
      input: [
        { type: 'text', text: 'Prior attempt' },
        { type: 'text', text: 'Saved source' },
        { type: 'text', text: 'Prepared user command' },
        { type: 'image', url: 'data:image/png;base64,AQ==' },
      ],
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/workspace'] },
      effort: 'low',
      additionalContext,
    });
  });

  it('accepts the ordinary command nullable effort and omits it from the native request', () => {
    const input = {
      threadId: 'thread',
      commandId: 'command',
      model: 'offline',
      prompt: 'Original request',
      additionalContext: {},
      modelImages: true,
      reasoningEffort: null,
    } satisfies Parameters<typeof codexTurnStartParams>[0];
    expect(codexTurnStartParams(input)).not.toHaveProperty('effort');
  });

  it('keeps native continuation input empty and omits absent optional parameters', () => {
    const base = {
      threadId: 'thread',
      commandId: 'command',
      model: 'offline',
      prompt: 'Original request',
      additionalContext: {},
      modelImages: true,
    };
    expect(codexTurnStartParams(base)).toEqual({
      threadId: 'thread',
      clientUserMessageId: 'command',
      model: 'offline',
      input: [{ type: 'text', text: 'Original request' }],
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly' },
    });
    expect(
      codexTurnStartParams({
        ...base,
        continuation: true,
        attemptContext: 'Do not replay',
        savedSourceContext: 'Do not replay',
        images: [{ mediaType: 'image/png', data: 'AQ==' }],
        modelImages: true,
      }).input,
    ).toEqual([]);
  });

  it('drops image items and records the omission for a model without image input', () => {
    const params = codexTurnStartParams({
      threadId: 'thread',
      commandId: 'command',
      model: 'rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4',
      prompt: 'Prepared user command',
      images: [
        { mediaType: 'image/png', data: 'AQ==' },
        { mediaType: 'image/jpeg', data: 'Ag==' },
      ],
      modelImages: false,
      additionalContext: {},
    });
    expect(params.input).toEqual([
      {
        type: 'text',
        text: 'Prepared user command\n\n[image omitted: model has no image input]',
      },
    ]);
    expect(JSON.stringify(params)).not.toContain('AQ==');
  });

  it('preserves every Unicode byte in generation-bound ordered application fragments', () => {
    const value = 'Complete repository guidance 🦉 完整上下文\n'.repeat(100);
    const fragments = codexApplicationContextFragments(value);
    const keys = Object.keys(fragments).sort();
    expect(keys.length).toBeGreaterThan(1);
    expect(keys.map((key) => fragments[key].value).join('')).toBe(value);
    expect(
      Object.values(fragments).every(
        (fragment) => fragment.kind === 'application' && Buffer.byteLength(fragment.value) <= 800,
      ),
    ).toBe(true);
    const changed = codexApplicationContextFragments(value + 'changed');
    expect(Object.keys(changed).some((key) => key in fragments)).toBe(false);
    expect(() => codexApplicationContextFragments('\ud800')).toThrow('invalid Unicode');
    expect(() => codexApplicationContextFragments('x'.repeat(1048577))).toThrow('delivery bound');
  });
});

it.each(['live', 'disabled'] as const)(
  'gives the main Codex thread research guidance matching %s access',
  (webSearch) => {
    const options = codexThreadOptions({
      model: 'offline',
      modelProvider: 'openai',
      cwd: '/workspace',
      runtimeConfig: { web_search: 'live' },
      webSearch,
      systemPrompt: 'Original guidance',
    });
    expect(options.developerInstructions).toContain('Original guidance');
    expect(options.developerInstructions).toContain('Reuse sources already read');
    expect(options.developerInstructions).toContain('filter fields and paginate');
    expect(options.developerInstructions).toContain('concrete evidence gap');
    if (webSearch === 'live') {
      expect(options.developerInstructions).toContain('Native web search is enabled');
      expect(options.developerInstructions).toContain('Prefer native search, open and find');
      expect(options.developerInstructions).not.toContain('Native web search is disabled');
    } else {
      expect(options.developerInstructions).toContain('Native web search is disabled');
      expect(options.developerInstructions).toContain('between turns');
      expect(options.developerInstructions).not.toContain('Native web search is enabled');
    }
    expect(options.config.web_search).toBe(webSearch);
  },
);

it('publishes admitted current workspace in each native turn without a preparation/discovery call', () => {
  const nativeExecution = codexNativeExecutionPolicy({
    bindingRevision: 'offline',
    mode: 'agent',
    cwd: '/adopted-task',
    readableRoots: ['/'],
    writableRoots: ['/adopted-task'],
    deniedRoots: ['/credentials'],
  });
  const result = codexTurnStartParams({
    commandId: 'continue',
    threadId: 'thread',
    model: 'offline',
    prompt: 'Continue',
    additionalContext: {},
    modelImages: true,
    nativeExecution,
  });
  expect(result.additionalContext?.['mitzo.active-workspace']).toMatchObject({
    kind: 'application',
    value: expect.stringContaining('"workingDirectory":"/adopted-task"'),
  });
  expect(result.additionalContext?.['mitzo.active-workspace'].value).toContain(
    'Use native tools directly',
  );
  const thread = codexThreadOptions({
    model: 'offline',
    modelProvider: 'openai',
    cwd: nativeExecution.cwd,
    runtimeConfig: {},
    webSearch: 'disabled',
    systemPrompt: '',
    nativeExecution,
  });
  for (const guidance of [
    thread.developerInstructions,
    result.additionalContext!['mitzo.active-workspace'].value,
  ]) {
    for (const operation of ['mkdir', 'git init', 'git remote add', 'git remote set-url'])
      expect(guidance).toContain(operation);
    // Existing GitHub repositories attach from the shared mirror, not a clone.
    expect(guidance).toContain('call AttachRepositoryCheckout when it is listed');
    // Profiles that do not select the tool keep a native clone route.
    expect(guidance).toContain('only without it, git clone into .repository-tasks/<name>');
    expect(guidance).toContain('requested directory');
    expect(guidance).toContain('exact native filesystem permission');
    expect(guidance).toContain('optional');
    expect(guidance).toContain('already assigned a task branch');
    expect(guidance).toContain('do not switch or rename');
    expect(guidance).not.toContain('Another repository needs its own verified preparation');
  }
  expect(result.input).toEqual([{ type: 'text', text: 'Continue' }]);
});
