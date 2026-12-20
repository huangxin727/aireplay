import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';

export interface VncStatus {
  supported: boolean;
  active: boolean;
  external: boolean;
  display: string;
  port: number;
  startedAt: number;
  autoStopAt: number;
  urlPath: string;
  detail: string;
}

export interface VncManagerOptions {
  display?: string;
  vncPort?: number;
  webPort?: number;
  webRoot?: string;
  defaultTimeoutMs?: number;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
  onAutoTimeout?: () => Promise<void> | void;
}

export const NOVNC_IFRAME_PATH = '/vnc/vnc.html?path=vnc/websockify&autoconnect=true&resize=scale';

export async function isTcpPortOpen(port: number, host = '127.0.0.1', timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/**
 * 按需管理容器内轻量 Xvfb + x11vnc + noVNC (websockify) 进程：
 * - 日常完全关闭，0 额外常驻内存；
 * - 需人工处理七鱼安全验证/扫码登录时由已鉴权的控制台一键拉起；
 * - 验证完成后一键关闭或 15 分钟无操作自动回收。
 */
export class VncManager {
  private readonly display: string;
  private readonly vncPort: number;
  private readonly webPort: number;
  private readonly webRoot: string;
  private readonly defaultTimeoutMs: number;
  private readonly onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
  private readonly onAutoTimeout?: () => Promise<void> | void;

  private xvfbProc: ChildProcess | null = null;
  private x11vncProc: ChildProcess | null = null;
  private websockifyProc: ChildProcess | null = null;
  private active = false;
  private external = false;
  private startedAt = 0;
  private autoStopAt = 0;
  private autoStopTimer: NodeJS.Timeout | null = null;

  constructor(options: VncManagerOptions = {}) {
    this.display = options.display ?? ':99';
    this.vncPort = options.vncPort ?? 5900;
    this.webPort = options.webPort ?? 6080;
    this.webRoot = options.webRoot ?? '/usr/share/novnc';
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 15 * 60 * 1000;
    this.onLog = options.onLog;
    this.onAutoTimeout = options.onAutoTimeout;
  }

  getPort(): number {
    return this.webPort;
  }

  getDisplay(): string {
    return this.display;
  }

  async getStatus(): Promise<VncStatus> {
    const supported = process.platform === 'linux';
    if (!supported) {
      return {
        supported: false,
        active: false,
        external: false,
        display: this.display,
        port: this.webPort,
        startedAt: 0,
        autoStopAt: 0,
        urlPath: NOVNC_IFRAME_PATH,
        detail: '当前为非 Linux 环境，请直接在本机浏览器窗口中操作',
      };
    }

    const listening = await isTcpPortOpen(this.webPort);
    if (!listening && this.active) {
      this.active = false;
      this.external = false;
      this.clearTimer();
    } else if (listening && !this.active) {
      // 兼容通过 docker-entrypoint.sh (ENABLE_VNC_LOGIN=true) 预先启动的 noVNC
      this.active = true;
      this.external = true;
      this.startedAt = this.startedAt || Date.now();
    }

    return {
      supported: true,
      active: this.active && listening,
      external: this.external,
      display: this.display,
      port: this.webPort,
      startedAt: this.startedAt,
      autoStopAt: this.autoStopAt,
      urlPath: NOVNC_IFRAME_PATH,
      detail:
        this.active && listening
          ? this.external
            ? '远程验证画布运行中（由容器启动项开启）'
            : '远程验证画布运行中（通过控制台安全通道访问）'
          : '远程验证画布未启动（低内存待机）',
    };
  }

  async start(timeoutMs = this.defaultTimeoutMs): Promise<{ ok: boolean; status: VncStatus; error?: string }> {
    if (process.platform !== 'linux') {
      return {
        ok: false,
        status: await this.getStatus(),
        error: '当前运行在本地非 Linux 环境，无需 noVNC，请直接在弹出的本机浏览器窗口中完成验证',
      };
    }

    // 若 6080 已由容器启动脚本或上次会话监听，直接复用并续期
    if (await isTcpPortOpen(this.webPort)) {
      this.active = true;
      if (!this.websockifyProc) {
        this.external = true;
      } else {
        this.scheduleAutoStop(timeoutMs);
      }
      this.startedAt = this.startedAt || Date.now();
      return { ok: true, status: await this.getStatus() };
    }

    // 清理可能残留的陈旧进程
    await this.killManagedProcesses();

    const displayNum = this.display.replace(/^:/, '');
    const xSocketPath = `/tmp/.X11-unix/X${displayNum}`;
    const hasExistingX = await fs
      .access(xSocketPath)
      .then(() => true)
      .catch(() => false);

    try {
      if (!hasExistingX) {
        this.xvfbProc = spawn(
          'Xvfb',
          [this.display, '-screen', '0', '1440x900x24', '-ac', '+extension', 'GLX', '+render', '-noreset'],
          { stdio: 'ignore' },
        );
        this.xvfbProc.on('error', (err) => {
          this.onLog?.('error', `启动 Xvfb 失败: ${err.message}`);
        });
        await new Promise((r) => setTimeout(r, 700));
      }

      this.x11vncProc = spawn(
        'x11vnc',
        [
          '-display',
          this.display,
          '-forever',
          '-shared',
          '-nopw',
          '-listen',
          '127.0.0.1',
          '-rfbport',
          String(this.vncPort),
        ],
        { stdio: 'ignore' },
      );
      this.x11vncProc.on('error', (err) => {
        this.onLog?.('error', `启动 x11vnc 失败: ${err.message}`);
      });

      // 等待 x11vnc 端口就绪（最多 4 秒）
      let vncReady = false;
      for (let i = 0; i < 16; i += 1) {
        if (await isTcpPortOpen(this.vncPort, '127.0.0.1', 300)) {
          vncReady = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!vncReady) {
        await this.killManagedProcesses();
        return {
          ok: false,
          status: await this.getStatus(),
          error: 'x11vnc 启动超时，请确认容器已安装 xvfb / x11vnc / novnc',
        };
      }

      this.websockifyProc = spawn(
        'websockify',
        [`--web=${this.webRoot}`, String(this.webPort), `127.0.0.1:${this.vncPort}`],
        { stdio: 'ignore' },
      );
      this.websockifyProc.on('error', (err) => {
        this.onLog?.('error', `启动 websockify 失败: ${err.message}`);
      });

      // 等待 noVNC HTTP/WS 端口就绪（最多 5 秒）
      let webReady = false;
      for (let i = 0; i < 20; i += 1) {
        if (await isTcpPortOpen(this.webPort, '127.0.0.1', 300)) {
          webReady = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!webReady) {
        await this.killManagedProcesses();
        return {
          ok: false,
          status: await this.getStatus(),
          error: 'noVNC (websockify) 启动超时，请查看容器日志',
        };
      }

      this.active = true;
      this.external = false;
      this.startedAt = Date.now();
      this.scheduleAutoStop(timeoutMs);
      this.onLog?.('info', `已按需启动 noVNC 安全通道（内部端口 ${this.webPort}，将于 ${Math.round(timeoutMs / 60000)} 分钟后自动关闭回收内存）`);
      return { ok: true, status: await this.getStatus() };
    } catch (err) {
      await this.killManagedProcesses();
      return {
        ok: false,
        status: await this.getStatus(),
        error: `启动 noVNC 失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async stop(): Promise<{ ok: boolean; status: VncStatus }> {
    this.clearTimer();
    if (this.external) {
      this.active = await isTcpPortOpen(this.webPort);
      return { ok: true, status: await this.getStatus() };
    }
    await this.killManagedProcesses();
    this.active = false;
    this.startedAt = 0;
    this.autoStopAt = 0;
    this.onLog?.('info', '已关闭 noVNC 远程验证画布并释放桌面进程内存');
    return { ok: true, status: await this.getStatus() };
  }

  private scheduleAutoStop(timeoutMs: number): void {
    this.clearTimer();
    const safeMs = Math.max(60_000, timeoutMs);
    this.autoStopAt = Date.now() + safeMs;
    this.autoStopTimer = setTimeout(() => {
      this.autoStopTimer = null;
      this.onLog?.('info', 'noVNC 远程验证画布已达到自动超时上限，正在自动关闭以回收内存...');
      void Promise.resolve(this.onAutoTimeout?.()).catch(() => {});
    }, safeMs);
    this.autoStopTimer.unref?.();
  }

  private clearTimer(): void {
    if (this.autoStopTimer) {
      clearTimeout(this.autoStopTimer);
      this.autoStopTimer = null;
    }
  }

  private async killManagedProcesses(): Promise<void> {
    const procs = [this.websockifyProc, this.x11vncProc, this.xvfbProc];
    this.websockifyProc = null;
    this.x11vncProc = null;
    this.xvfbProc = null;

    for (const proc of procs) {
      if (!proc || proc.killed || proc.exitCode !== null) continue;
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }

    await new Promise((r) => setTimeout(r, 400));

    for (const proc of procs) {
      if (!proc || proc.killed || proc.exitCode !== null) continue;
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }
}
