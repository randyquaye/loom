import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// Ubuntu's SSM document launches /bin/sh (dash), even when the operator uses Bash locally.
const ssmShell = process.platform === 'linux' ? '/bin/sh' : '/bin/dash'
describe.skipIf(!existsSync(ssmShell))('operator drain through the default SSM shell', () => {
  it.each(['on', 'off', 'status'])('executes %s and keeps credential lookup on the host', async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'loom-drain-script-'))
    const bin = path.join(root, 'bin')
    const token = 'fixture-operator-token'
    try {
      await mkdir(bin)
      await copyFile('infra/host/drain.sh', path.join(root, 'drain.sh'))
      await writeFile(
        path.join(root, 'stack.sh'),
        'load_stack() { AWS_REGION=test; LOOM_INFRA_DIR="$LOOM_DRAIN_FIXTURE"; }\n'
      )
      const executable = (name: string, source: string) =>
        writeFile(path.join(bin, name), `#!${process.execPath}\n${source}`, { mode: 0o755 })
      await executable('terraform', 'console.log("i-fixture")')
      await executable(
        'cat',
        `const fs=require('node:fs'); process.stdout.write(process.argv[2] === '/etc/loom/operator.token' ? '${token}\\n' : fs.readFileSync(0))`
      )
      await executable(
        'curl',
        `
        const fs=require('node:fs'); const args=process.argv.slice(2);
        const header=fs.readFileSync(0,'utf8');
        fs.writeFileSync(process.env.LOOM_DRAIN_FIXTURE+'/request.json',JSON.stringify({args,header}));
        const body=args[args.indexOf('--data')+1];
        console.log(JSON.stringify({draining:body ? JSON.parse(body).draining : true,activeTurns:[],terminals:[],forwards:[],setup:[]}));
      `
      )
      await executable(
        'aws',
        `
        const fs=require('node:fs'); const cp=require('node:child_process');
        const args=process.argv.slice(2); const root=process.env.LOOM_DRAIN_FIXTURE;
        if(args[1]==='send-command') {
          const command=JSON.parse(args[args.indexOf('--parameters')+1]).commands[0];
          fs.writeFileSync(root+'/command.txt',command);
          const result=cp.spawnSync(process.env.LOOM_SSM_TEST_SHELL,['-c',command],{encoding:'utf8'});
          fs.writeFileSync(root+'/result.json',JSON.stringify({Status:result.status===0?'Success':'Failed',StandardOutputContent:result.stdout,StandardErrorContent:result.stderr}));
          console.log('command-fixture');
        } else if(args[1]==='wait') {
          process.exit(JSON.parse(fs.readFileSync(root+'/result.json')).Status==='Success'?0:1);
        } else if(args[1]==='get-command-invocation') {
          process.stdout.write(fs.readFileSync(root+'/result.json'));
        } else { process.exit(1); }
      `
      )
      const result = spawnSync('bash', [path.join(root, 'drain.sh'), 'fixture', mode], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          LOOM_DRAIN_FIXTURE: root,
          LOOM_SSM_TEST_SHELL: ssmShell
        }
      })
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout).draining).toBe(mode !== 'off')
      const request = JSON.parse(await readFile(path.join(root, 'request.json'), 'utf8')) as {
        args: string[]
        header: string
      }
      expect(request.args[request.args.indexOf('-X') + 1]).toBe(mode === 'status' ? 'GET' : 'POST')
      expect(request.args.at(-1)).toBe('http://127.0.0.1:3877/admin/drain')
      expect(request.header).toBe(`Authorization: Bearer ${token}\n`)
      expect(await readFile(path.join(root, 'command.txt'), 'utf8')).not.toContain(token)
      expect(result.stdout).not.toContain(token)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
