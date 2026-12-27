import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
const [, , label, runs, exe, ...args] = process.argv;
const win = process.platform === 'win32';
const ps = `
$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine
$perf = @{}; Get-CimInstance Win32_PerfRawData_PerfProc_Process | ForEach-Object { $perf[[int]$_.IDProcess] = $_ }
$ids = @(ROOT); $grew = $true
while ($grew) { $grew = $false; foreach ($p in $all) { if (($ids -contains $p.ParentProcessId) -and -not ($ids -contains $p.ProcessId)) { $ids += $p.ProcessId; $grew = $true } } }
$all | Where-Object { $ids -contains $_.ProcessId } | ForEach-Object {
  $q = $perf[[int]$_.ProcessId]; $t = if ($_.CommandLine -match '--type=([\\w-]+)') { $Matches[1] } else { 'main' }
  [pscustomobject]@{ name=$_.Name; type=$t; pws=[math]::Round($q.WorkingSetPrivate/1MB); priv=[math]::Round($q.PrivateBytes/1MB) } } | ConvertTo-Json -Compress`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
for (let i = 0; i < +runs; i++) {
  let ready;
  const seen = new Promise(r => (ready = r));
  const server = http.createServer((_q, s) => { s.end(); ready(performance.now()); }).listen(48123, '127.0.0.1');
  const t0 = performance.now();
  const child = spawn(exe, args, { stdio: 'ignore', env: { ...process.env } });
  const t = await Promise.race([seen, sleep(60000)]);
  await sleep(12000);
  let rows = [];
  if (win) rows = [JSON.parse(execFileSync('powershell', ['-NoProfile', '-Command', ps.replace('ROOT', child.pid)]).toString())].flat();
  const sum = k => rows.reduce((a, r) => a + r[k], 0);
  console.log(`RESULT ${label} run${i + 1} ready=${t ? Math.round(t - t0) : 'never'}ms privateWorkingSet=${sum('pws')}MB privateBytes=${sum('priv')}MB ${rows.map(r => `${r.name}:${r.type}=${r.pws}`).join(' ')}`);
  if (win) try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  else child.kill('SIGKILL');
  server.closeAllConnections(); server.close();
  await sleep(1500);
}
process.exit(0);
