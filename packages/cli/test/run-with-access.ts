import { managedPath, queryWorkspaceStatus } from '@veridia/core';
import { defineCommand } from '../src/command.ts';
import { createCli } from '../src/run-cli.ts';

const cli = createCli([
  defineCommand({
    name: 'inspect',
    access: 'read',
    prepare: ({ cwd, now }) => async (reader) => {
      const { features } = await queryWorkspaceStatus(cwd, { reader, now: now() });
      const data = { canWrite: 'apply' in reader, titles: features.map(({ title }) => title) };
      return { exitCode: 0, data, text: '' };
    },
  }),
  defineCommand({
    name: 'write',
    access: 'write',
    directories: ['qa/generated/briefs', 'qa/generated/specs'],
    positional: 'required',
    prepare(_, { positional }) {
      const path = managedPath(positional);
      return async (store) => {
        const before = await store.read(path);
        const written = await store.apply({ writes: [{ before, bytes: Buffer.from('updated') }] });
        return { exitCode: 0, data: { written }, text: '' };
      };
    },
  }),
]);

const { env, stdin, stdout, stderr } = process;
const context = { cwd: process.cwd(), now: () => new Date(0), env, stdin, stdout, stderr };
process.exitCode = await cli(process.argv.slice(2), context);
