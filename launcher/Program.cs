using System.Diagnostics;
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace LocalScribeLauncher;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        Application.Run(new LauncherForm());
    }
}

internal sealed class LauncherForm : Form
{
    private const string ServiceUrl = "http://127.0.0.1:3000/";

    private readonly Label _statusLabel = new();
    private readonly Label _detailLabel = new();
    private readonly Button _openButton = new();
    private readonly Button _exitButton = new();
    private readonly HttpClient _httpClient = new();
    private readonly string _projectRoot;
    private Process? _nodeProcess;
    private JobObject? _job;
    private bool _closing;

    public LauncherForm()
    {
        _projectRoot = ProjectLocator.FindRoot();

        Text = "LocalScribe 本地转录服务";
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(460, 250);
        ClientSize = new Size(520, 270);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;

        BuildLayout();
        Shown += async (_, _) => await StartServiceAsync();
        FormClosing += (_, _) => StopService();
    }

    private void BuildLayout()
    {
        var title = new Label
        {
            AutoSize = true,
            Font = new Font("Microsoft YaHei UI", 16, FontStyle.Bold),
            Text = "LocalScribe",
            Location = new Point(24, 22),
        };

        var subtitle = new Label
        {
            AutoSize = true,
            ForeColor = Color.DimGray,
            Text = "本地实时转录 / 文件转写 + Ollama 润色",
            Location = new Point(26, 56),
        };

        _statusLabel.AutoSize = true;
        _statusLabel.Font = new Font("Microsoft YaHei UI", 11, FontStyle.Bold);
        _statusLabel.Location = new Point(26, 98);
        _statusLabel.Text = "正在启动服务...";

        _detailLabel.AutoEllipsis = true;
        _detailLabel.ForeColor = Color.DimGray;
        _detailLabel.Location = new Point(26, 130);
        _detailLabel.Size = new Size(465, 42);
        _detailLabel.Text = $"项目目录：{_projectRoot}";

        _openButton.Enabled = false;
        _openButton.Text = "打开网页";
        _openButton.Size = new Size(140, 38);
        _openButton.Location = new Point(26, 200);
        _openButton.Click += (_, _) => OpenBrowser();

        _exitButton.Text = "关闭服务并退出";
        _exitButton.Size = new Size(160, 38);
        _exitButton.Location = new Point(182, 200);
        _exitButton.Click += (_, _) => Close();

        Controls.AddRange([title, subtitle, _statusLabel, _detailLabel, _openButton, _exitButton]);
    }

    private async Task StartServiceAsync()
    {
        try
        {
            if (!File.Exists(Path.Combine(_projectRoot, "server.mjs")))
                throw new InvalidOperationException("没有找到 server.mjs，请把 EXE 放在 LocalScribe 项目目录或其子目录中。");

            var nodePath = Environment.GetEnvironmentVariable("LOCALSCRIBE_NODE") ?? "node.exe";
            _job = new JobObject($"LocalScribe-{Environment.ProcessId}");
            var startInfo = new ProcessStartInfo
            {
                FileName = nodePath,
                WorkingDirectory = _projectRoot,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            startInfo.ArgumentList.Add("server.mjs");
            ConfigureRuntimeEnvironment(startInfo);

            _nodeProcess = Process.Start(startInfo)
                ?? throw new InvalidOperationException("无法启动 Node.js。");
            _nodeProcess.EnableRaisingEvents = true;
            _nodeProcess.Exited += (_, _) =>
            {
                if (!_closing)
                    SetStatus("服务已退出", "Node.js 进程意外结束，请检查 Node.js 和项目依赖。", Color.Firebrick);
            };
            _job.Assign(_nodeProcess);

            SetStatus("正在等待网页服务...", "Node.js 已启动，等待 http://127.0.0.1:3000 可访问。", Color.DarkGoldenrod);
            if (!await WaitForServiceAsync(TimeSpan.FromSeconds(30)))
                throw new TimeoutException("等待 LocalScribe 服务超过 30 秒。");

            SetStatus("服务运行中", "关闭此窗口会自动终止 Node.js、Fun-ASR/Python 及其子进程。", Color.DarkGreen);
            _openButton.Enabled = true;
            OpenBrowser();
        }
        catch (Exception error)
        {
            SetStatus("启动失败", error.Message, Color.Firebrick);
            _openButton.Enabled = false;
        }
    }

    private void ConfigureRuntimeEnvironment(ProcessStartInfo startInfo)
    {
        startInfo.Environment["FUN_ASR_DISABLE_UPDATE"] = "true";
        startInfo.Environment["FUN_ASR_ENABLE_CTC_DECODER"] = "false";

        var model = Environment.GetEnvironmentVariable("FUN_ASR_MODEL")
                    ?? ModelLocator.FindSnapshot("models--FunAudioLLM--Fun-ASR-Nano-2512", requireLargeModel: true);
        var vad = Environment.GetEnvironmentVariable("FUN_ASR_VAD_MODEL")
                  ?? ModelLocator.FindSnapshot("models--funasr--fsmn-vad", requireLargeModel: false);

        if (!string.IsNullOrWhiteSpace(model))
            startInfo.Environment["FUN_ASR_MODEL"] = model;
        if (!string.IsNullOrWhiteSpace(vad))
            startInfo.Environment["FUN_ASR_VAD_MODEL"] = vad;
    }

    private async Task<bool> WaitForServiceAsync(TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline)
        {
            try
            {
                using var response = await _httpClient.GetAsync(ServiceUrl);
                if ((int)response.StatusCode < 500)
                    return true;
            }
            catch (HttpRequestException)
            {
                // Node is still starting.
            }

            await Task.Delay(300);
        }

        return false;
    }

    private void OpenBrowser()
    {
        Process.Start(new ProcessStartInfo(ServiceUrl) { UseShellExecute = true });
    }

    private void SetStatus(string status, string detail, Color color)
    {
        if (IsDisposed) return;
        if (InvokeRequired)
        {
            BeginInvoke(() => SetStatus(status, detail, color));
            return;
        }

        _statusLabel.Text = status;
        _statusLabel.ForeColor = color;
        _detailLabel.Text = detail;
    }

    private void StopService()
    {
        if (_closing) return;
        _closing = true;
        _openButton.Enabled = false;

        // The Job Object is configured with KILL_ON_JOB_CLOSE, so this also
        // terminates Python/Fun-ASR children created later by server.mjs.
        _job?.Terminate();
        try
        {
            if (_nodeProcess is { HasExited: false })
                _nodeProcess.WaitForExit(3000);
        }
        catch (InvalidOperationException)
        {
            // The process exited between the check and WaitForExit.
        }

        _job?.Dispose();
        _job = null;
        _nodeProcess?.Dispose();
        _nodeProcess = null;
        _httpClient.Dispose();
    }
}

internal static class ProjectLocator
{
    public static string FindRoot()
    {
        var candidates = new List<string>();
        var configured = Environment.GetEnvironmentVariable("LOCALSCRIBE_ROOT");
        if (!string.IsNullOrWhiteSpace(configured))
            candidates.Add(configured);
        candidates.Add(AppContext.BaseDirectory);
        candidates.Add(Environment.CurrentDirectory);

        foreach (var candidate in candidates)
        {
            var current = Path.GetFullPath(candidate);
            for (var i = 0; i < 8; i++)
            {
                if (File.Exists(Path.Combine(current, "server.mjs")))
                    return current;
                var parent = Directory.GetParent(current);
                if (parent is null) break;
                current = parent.FullName;
            }
        }

        return Path.GetFullPath(AppContext.BaseDirectory);
    }
}

internal static class ModelLocator
{
    public static string? FindSnapshot(string modelDirectoryName, bool requireLargeModel)
    {
        var cacheRoot = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            ".cache", "huggingface", "hub", modelDirectoryName, "snapshots");
        if (!Directory.Exists(cacheRoot)) return null;

        return Directory.EnumerateDirectories(cacheRoot)
            .Where(path => IsUsable(path, requireLargeModel))
            .OrderByDescending(path => File.GetLastWriteTimeUtc(Path.Combine(path, "model.pt")))
            .FirstOrDefault();
    }

    private static bool IsUsable(string path, bool requireLargeModel)
    {
        var modelFile = Path.Combine(path, "model.pt");
        if (!File.Exists(modelFile)) return false;
        return !requireLargeModel || new FileInfo(modelFile).Length > 1_000_000_000;
    }
}

internal sealed class JobObject : IDisposable
{
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JobObjectLimitKillOnJobClose = 0x2000;
    private IntPtr _handle;

    public JobObject(string name)
    {
        _handle = CreateJobObject(IntPtr.Zero, name);
        if (_handle == IntPtr.Zero)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "无法创建 Windows Job Object。");

        var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            BasicLimitInformation = new JOBOBJECT_BASIC_LIMIT_INFORMATION
            {
                LimitFlags = JobObjectLimitKillOnJobClose,
            },
        };
        if (!SetInformationJobObject(
                _handle,
                JobObjectExtendedLimitInformation,
                ref limits,
                (uint)Marshal.SizeOf<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>()))
        {
            Dispose();
            throw new Win32Exception(Marshal.GetLastWin32Error(), "无法配置 Windows Job Object。");
        }
    }

    public void Assign(Process process)
    {
        if (!AssignProcessToJobObject(_handle, process.Handle))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "无法接管 Node.js 子进程。");
    }

    public void Terminate()
    {
        if (_handle != IntPtr.Zero)
            TerminateJobObject(_handle, 0);
    }

    public void Dispose()
    {
        if (_handle == IntPtr.Zero) return;
        CloseHandle(_handle);
        _handle = IntPtr.Zero;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string? name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr job,
        int infoType,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info,
        uint infoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }
}
