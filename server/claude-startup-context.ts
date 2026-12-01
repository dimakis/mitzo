import { createHash } from 'node:crypto';
import { compileProjectInstructions } from './agent-context-compiler.js';
import { prepareHostKnowledge, hostKnowledgeReceipt } from './published-host-knowledge.js';

/** The checkout's only instruction document is the exact AGENTS.md that the
 * selected publication already delivers. The published copy supersedes the task
 * checkout and is what receipts hash, so it is the one kept. Any other or
 * differing document (another repository, task edits) is still delivered. */
function publishedCopy(
  project: { sources: { path: string }[]; included: { source: string; content: string }[] },
  published: Record<string, { sha256: string }> | undefined,
) {
  const digest = published?.['AGENTS.md']?.sha256;
  return (
    !!digest &&
    project.sources.length === 1 &&
    project.included.length === 1 &&
    project.included[0].source === 'AGENTS.md' &&
    createHash('sha256').update(project.included[0].content).digest('hex') === digest
  );
}

/** SDK consumer of existing context/publication owners. No source enrollment,
 * account settings, private native-memory access or additional permission system. */
export function createClaudeStartupContext(owners: {
  session: object;
  cwd: string;
  preserveProfile: boolean;
  assertCurrent(signal: AbortSignal): Promise<void>;
}) {
  let prepared: { text: string; knowledge?: string } | undefined;
  return {
    async prepare(signal: AbortSignal) {
      prepared = undefined;
      signal.throwIfAborted();
      // Preparation only reads. Authority is checked after the reads, before
      // the context can be used; each check reruns workspace reservation and
      // checkout validation, so a second check before the reads is not repeated.
      const knowledge = await prepareHostKnowledge(owners.session, owners.preserveProfile, signal);
      const project = owners.preserveProfile
        ? undefined
        : await compileProjectInstructions(owners.cwd, signal);
      await owners.assertCurrent(signal);
      signal.throwIfAborted();
      if (knowledge) hostKnowledgeReceipt(owners.session, knowledge.context);
      prepared = {
        text:
          (project?.context.fullMarkdown && !publishedCopy(project.context, knowledge?.files)
            ? `\n\n# Project instructions\n${project.context.fullMarkdown}`
            : '') + (knowledge ? `\n\n${knowledge.context}` : ''),
        knowledge: knowledge?.context,
      };
    },
    text: () => prepared?.text ?? '',
    assertCurrent() {
      if (!prepared) throw Error('Claude startup context has not been prepared');
      if (prepared.knowledge) hostKnowledgeReceipt(owners.session, prepared.knowledge);
    },
    receipt() {
      if (!prepared) throw Error('Claude startup context has not been prepared');
      return prepared.knowledge
        ? hostKnowledgeReceipt(owners.session, prepared.knowledge)
        : undefined;
    },
  };
}
