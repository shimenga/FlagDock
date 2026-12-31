async function dpapi(value: string, decrypt: boolean): Promise<string> {
  if (!value) return '';
  if (process.platform !== 'win32') throw new Error('本版本的凭据保存使用 Windows DPAPI，请在 Windows 下运行。');
  const operation = decrypt
    ? '$b=[Convert]::FromBase64String($v);$o=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Write([Text.Encoding]::UTF8.GetString($o))'
    : '$b=[Text.Encoding]::UTF8.GetBytes($v);$o=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Write([Convert]::ToBase64String($o))';
  const script = '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$ErrorActionPreference="Stop";Add-Type -AssemblyName System.Security;$v=[Console]::In.ReadToEnd();'+operation;
  const proc = Bun.spawn(['powershell.exe','-NoProfile','-NonInteractive','-Command',script], { stdin:new Blob([value]),stdout:'pipe',stderr:'pipe' });
  const [text,code] = await Promise.all([new Response(proc.stdout).text(),proc.exited]);
  if(code!==0) throw new Error(decrypt?'无法读取此用户保存的凭据，请重新填写 API Key。':'无法使用 Windows DPAPI 保存凭据。');
  return text.replace(/^\uFEFF/,'');
}
export async function protectSecret(value: string): Promise<string> { return value?'dpapi:'+await dpapi(value,false):''; }
export async function revealSecret(value: string): Promise<string> { if(!value)return ''; if(!value.startsWith('dpapi:'))throw new Error('无法识别凭据格式，请重新配置 API Key。');return dpapi(value.slice(6),true); }
