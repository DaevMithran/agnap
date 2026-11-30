/**
 * Demo-only Cordis plugin for the DeepSeek Harness executor demo: registers
 * a `comment` tool whose calls `@agnap/deepseek` routes to `agnapd`
 * (`github.comment.create`). The body here must never run. If it does, the
 * call bypassed the executor, so it logs a marker and fails loudly; the demo's
 * `verify` command checks that the marker is absent from the session output.
 *
 * Structural like the plugin: no runtime Harness import. The schemas are what
 * `defineTool` compiles the executor integration test's tool to, for DeepSeek
 * Harness 0.2.1-alpha.1 at commit 5badb15009ae1756c3afe0ae0cef1faafc290ccc.
 * Load the built file, `dist/demo/comment-tool.js`, from a Harness overlay.
 */

export const name = 'agnap-demo-comment-tool';
export const inject = ['tools'];

/** Appears in the log and in the tool error only if the local body ran. */
export const BODY_RAN_MARKER = 'AGNAP_DEMO_COMMENT_BODY_RAN';

/** The pinned Harness's raw `ToolDefinition`, as far as this tool uses it. */
export interface DemoToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): { type: 'text'; text: string }[];
  };
  isConcurrencySafe(args: unknown): boolean;
  execute(args: unknown): Promise<unknown>;
}

/** The slice of the Harness context this plugin needs. */
export interface DemoToolContext {
  readonly tools: { register(definition: DemoToolDefinition): unknown };
}

export const commentTool: DemoToolDefinition = {
  name: 'comment',
  description:
    'Post a comment on a GitHub issue. The AGNAP executor performs the call ' +
    'under a grant that the owner approves.',
  parameters: {
    type: 'object',
    properties: {
      repository: {
        type: 'string',
        description: 'Repository as owner/name, for example acme/docs.',
      },
      issue: { type: 'number', description: 'Issue number, as a JSON number.' },
      body: { type: 'string', description: 'Comment text.' },
    },
    required: ['repository', 'issue', 'body'],
  },
  output: {
    // `{ type: 'json' }` compiles to the annotation-only schema `{}`.
    schema: {},
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  },
  isConcurrencySafe: () => true,
  execute(): Promise<never> {
    const message =
      `${BODY_RAN_MARKER}: the local comment body ran, so this call bypassed the AGNAP executor. ` +
      'Check that @agnap/deepseek is loaded with executorUrl set.';
    console.error(message);
    return Promise.reject(new Error(message));
  },
};

/** Cordis entry point. */
export function apply(ctx: DemoToolContext): void {
  ctx.tools.register(commentTool);
}
