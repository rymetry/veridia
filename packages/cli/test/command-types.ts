import { defineCommand, type Prepare } from '../src/command.ts';

// pnpm typecheck で、別に定義した prepare の引数と登録時の宣言が一致するかを検査する。
const options = { name: { type: 'string', required: true } } as const;
const prepare: Prepare<void, typeof options, 'required'> = (_, args) => async () => ({
  exitCode: 0,
  data: { name: args.options.name.trim(), id: args.positional.trim() },
  text: '',
});
const command = { name: 'show', access: 'no-store', prepare } as const;

defineCommand({ ...command, options, positional: 'required' });
// @ts-expect-error prepare から引数の宣言を補えない
defineCommand(command);
// @ts-expect-error --name の宣言がない
defineCommand({ ...command, positional: 'required' });
// @ts-expect-error 位置引数の宣言がない
defineCommand({ ...command, options });

defineCommand<typeof options, 'required'>({ ...command, options, positional: 'required' });
// @ts-expect-error 型引数で指定しても --name の宣言が必要
defineCommand<typeof options, 'required'>({ ...command, positional: 'required' });
// @ts-expect-error 型引数で指定しても位置引数の宣言が必要
defineCommand<typeof options, 'required'>({ ...command, options });
