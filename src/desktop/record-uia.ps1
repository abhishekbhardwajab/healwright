<#
  healwright Windows recorder.

  Watches one desktop app through Windows UI Automation and prints what the
  user does as JSON lines on stdout (one event per line). The healwright CLI
  turns the events into a test: `healwright desktop record --app <exe>`.

  Recorded: button/menu invokes, text typed into fields (final value; password
  fields are never captured), check box toggles, list/radio/tab selections and
  new windows (dialogs). It does not install a keyboard or mouse hook, so it
  sees only what UI Automation reports for the watched app.

  Stops when: a line "stop" arrives on stdin, -Seconds elapse, or the app exits.

  Usage:
    powershell -NoProfile -ExecutionPolicy Bypass -File record-uia.ps1 -App C:\Windows\System32\notepad.exe
    powershell -NoProfile -ExecutionPolicy Bypass -File record-uia.ps1 -Window "Untitled - Notepad"
#>
param(
  [string]$App = '',
  [string]$Arguments = '',
  [string]$Window = '',
  [int]$Seconds = 0
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
$refs = @(
  [System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.ControlType].Assembly.Location,
  [System.Windows.Rect].Assembly.Location
)

Add-Type -ReferencedAssemblies $refs -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class HealwrightRecorder {
  static readonly object Gate = new object();
  static readonly HashSet<int> Watched = new HashSet<int>();
  static int Pid;
  static volatile bool Stop;
  static TreeWalker Walker = TreeWalker.ControlViewWalker;

  static string Esc(string s) {
    if (s == null) return "";
    var sb = new StringBuilder();
    foreach (char c in s) {
      switch (c) {
        case '"': sb.Append("\\\""); break;
        case '\\': sb.Append("\\\\"); break;
        case '\n': sb.Append("\\n"); break;
        case '\r': sb.Append("\\r"); break;
        case '\t': sb.Append("\\t"); break;
        default: if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c); else sb.Append(c); break;
      }
    }
    return sb.ToString();
  }
  static string Q(string s) { return "\"" + Esc(s) + "\""; }

  static void Emit(string json) {
    lock (Gate) { Console.Out.WriteLine(json); Console.Out.Flush(); }
  }
  static long Now() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds; }

  static string TypeOf(AutomationElement e) {
    var p = e.Current.ControlType.ProgrammaticName;
    return p.StartsWith("ControlType.") ? p.Substring(12) : p;
  }

  /** Top-level window (child of the desktop) that holds the element. */
  static AutomationElement TopWindow(AutomationElement e) {
    var root = AutomationElement.RootElement;
    AutomationElement cur = e, parent = Walker.GetParent(e);
    while (parent != null && !Automation.Compare(parent, root)) { cur = parent; parent = Walker.GetParent(cur); }
    return cur;
  }

  static string PathJson(AutomationElement e, AutomationElement top) {
    var parts = new List<string>();
    var root = AutomationElement.RootElement;
    AutomationElement cur = e;
    while (cur != null && !Automation.Compare(cur, root)) {
      var parent = Walker.GetParent(cur);
      string type = TypeOf(cur);
      int index = 1, of = 0;
      if (parent != null) {
        for (var s = Walker.GetFirstChild(parent); s != null; s = Walker.GetNextSibling(s)) {
          if (TypeOf(s) != type) continue;
          of++;
          if (Automation.Compare(s, cur)) index = of;
        }
      }
      var c = cur.Current;
      parts.Insert(0, "{\"controlType\":" + Q(type) + ",\"name\":" + Q(c.Name) + ",\"automationId\":" + Q(c.AutomationId) + ",\"className\":" + Q(c.ClassName) + ",\"index\":" + index + ",\"of\":" + of + "}");
      if (Automation.Compare(cur, top)) break;
      cur = parent;
    }
    return "[" + string.Join(",", parts) + "]";
  }

  static int Count(AutomationElement top, Condition cond) {
    try { return top.FindAll(TreeScope.Subtree, cond).Count; } catch { return -1; }
  }

  static string Describe(AutomationElement e) {
    var c = e.Current;
    var top = TopWindow(e);
    var type = c.ControlType;
    var sb = new StringBuilder();
    sb.Append("\"controlType\":").Append(Q(TypeOf(e)));
    sb.Append(",\"automationId\":").Append(Q(c.AutomationId));
    sb.Append(",\"name\":").Append(Q(c.Name));
    sb.Append(",\"className\":").Append(Q(c.ClassName));
    sb.Append(",\"frameworkId\":").Append(Q(c.FrameworkId));
    sb.Append(",\"isPassword\":").Append(c.IsPassword ? "true" : "false");
    sb.Append(",\"windowTitle\":").Append(Q(top.Current.Name));
    sb.Append(",\"path\":").Append(PathJson(e, top));
    sb.Append(",\"counts\":{");
    var counts = new List<string>();
    if (!string.IsNullOrEmpty(c.AutomationId)) counts.Add("\"automationId\":" + Count(top, new PropertyCondition(AutomationElement.AutomationIdProperty, c.AutomationId)));
    if (!string.IsNullOrEmpty(c.Name)) {
      counts.Add("\"name\":" + Count(top, new PropertyCondition(AutomationElement.NameProperty, c.Name)));
      counts.Add("\"typeAndName\":" + Count(top, new AndCondition(new PropertyCondition(AutomationElement.ControlTypeProperty, type), new PropertyCondition(AutomationElement.NameProperty, c.Name))));
    }
    if (!string.IsNullOrEmpty(c.ClassName)) counts.Add("\"className\":" + Count(top, new PropertyCondition(AutomationElement.ClassNameProperty, c.ClassName)));
    sb.Append(string.Join(",", counts)).Append("}");
    return sb.ToString();
  }

  static void Safe(string kind, object sender, string extra) {
    try {
      var e = sender as AutomationElement;
      if (e == null) return;
      Emit("{\"kind\":" + Q(kind) + ",\"ts\":" + Now() + "," + Describe(e) + (extra ?? "") + "}");
    } catch (Exception ex) {
      Emit("{\"kind\":\"error\",\"ts\":" + Now() + ",\"message\":" + Q(ex.Message) + "}");
    }
  }

  static void OnInvoke(object sender, AutomationEventArgs a) { Safe("invoke", sender, null); }
  static void OnSelect(object sender, AutomationEventArgs a) { Safe("select", sender, null); }
  static AutomationElement LastValueElement;

  /** The element's text now: ValuePattern, else TextPattern (rich edit / document controls). */
  static string CurrentValue(AutomationElement e) {
    object p;
    try { if (e.TryGetCurrentPattern(ValuePattern.Pattern, out p)) return ((ValuePattern)p).Current.Value; } catch { }
    try { if (e.TryGetCurrentPattern(TextPattern.Pattern, out p)) return ((TextPattern)p).DocumentRange.GetText(-1); } catch { }
    return "";
  }

  static void EmitValue(AutomationElement e, object newValue) {
    bool secret = false;
    try { secret = e.Current.IsPassword; } catch { }
    if (secret) { Safe("value", e, ",\"value\":\"\""); return; }
    // Win32 edit controls (through the MSAA proxy) raise the event without the new value: read it.
    string v = Convert.ToString(newValue);
    if (string.IsNullOrEmpty(v)) v = CurrentValue(e);
    Safe("value", e, ",\"value\":" + Q(v));
  }

  static void OnProp(object sender, AutomationPropertyChangedEventArgs a) {
    var e = sender as AutomationElement;
    if (e == null) return;
    if (a.Property == ValuePattern.ValueProperty) {
      LastValueElement = e;
      EmitValue(e, a.NewValue);
    } else if (a.Property == TogglePattern.ToggleStateProperty) {
      Safe("toggle", sender, ",\"state\":" + Q(Convert.ToString(a.NewValue)));
    }
  }
  static void OnWindow(object sender, AutomationEventArgs a) {
    var e = sender as AutomationElement;
    if (e == null) return;
    try { if (e.Current.ProcessId != Pid) return; } catch { return; }
    Safe("window", sender, null);
    Watch(e);
  }

  static void Watch(AutomationElement w) {
    int h;
    try { h = w.Current.NativeWindowHandle; } catch { return; }
    lock (Gate) { if (Watched.Contains(h)) return; Watched.Add(h); }
    Automation.AddAutomationEventHandler(InvokePattern.InvokedEvent, w, TreeScope.Subtree, OnInvoke);
    Automation.AddAutomationEventHandler(SelectionItemPattern.ElementSelectedEvent, w, TreeScope.Subtree, OnSelect);
    Automation.AddAutomationPropertyChangedEventHandler(w, TreeScope.Subtree, OnProp, ValuePattern.ValueProperty, TogglePattern.ToggleStateProperty);
  }

  static AutomationElement FindWindow(string title, int timeoutMs) {
    var until = DateTime.Now.AddMilliseconds(timeoutMs);
    while (DateTime.Now < until) {
      foreach (AutomationElement w in AutomationElement.RootElement.FindAll(TreeScope.Children, Condition.TrueCondition)) {
        try { if (w.Current.Name.IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0) return w; } catch { }
      }
      Thread.Sleep(250);
    }
    throw new Exception("No open window title contains \"" + title + "\"");
  }

  public static void Run(string app, string args, string window, int seconds) {
    Exception failure = null;
    var t = new Thread(() => { try { Record(app, args, window, seconds); } catch (Exception ex) { failure = ex; } });
    t.SetApartmentState(ApartmentState.MTA);
    t.Start();
    t.Join();
    if (failure != null) {
      Emit("{\"kind\":\"error\",\"ts\":" + Now() + ",\"message\":" + Q(failure.Message) + "}");
      Environment.ExitCode = 1;
    }
  }

  static void Record(string app, string args, string window, int seconds) {
    Process proc = null;
    AutomationElement win;
    if (!string.IsNullOrEmpty(app)) {
      proc = Process.Start(new ProcessStartInfo(app, args ?? "") { UseShellExecute = true });
      var until = DateTime.Now.AddSeconds(30);
      IntPtr hwnd = IntPtr.Zero;
      while (DateTime.Now < until && hwnd == IntPtr.Zero) {
        try { proc.Refresh(); hwnd = proc.MainWindowHandle; } catch { }
        if (hwnd == IntPtr.Zero) Thread.Sleep(200);
      }
      if (hwnd == IntPtr.Zero) throw new Exception("The app window did not open within 30 seconds (for UWP apps, start the app and use -Window)");
      win = AutomationElement.FromHandle(hwnd);
    } else if (!string.IsNullOrEmpty(window)) {
      win = FindWindow(window, 30000);
    } else throw new Exception("Pass -App <exe> or -Window <title>");

    Pid = win.Current.ProcessId;
    Watch(win);
    Automation.AddAutomationEventHandler(WindowPattern.WindowOpenedEvent, AutomationElement.RootElement, TreeScope.Children, OnWindow);
    Emit("{\"kind\":\"start\",\"ts\":" + Now() + ",\"processId\":" + Pid + ",\"windowTitle\":" + Q(win.Current.Name) + ",\"app\":" + Q(app) + "}");

    var reader = new Thread(() => {
      try { string l; while ((l = Console.In.ReadLine()) != null) { if (l.Trim() == "stop") { Stop = true; break; } } } catch { }
    });
    reader.IsBackground = true;
    reader.Start();

    var end = seconds > 0 ? DateTime.Now.AddSeconds(seconds) : DateTime.MaxValue;
    while (!Stop && DateTime.Now < end) {
      if (proc != null) { try { if (proc.HasExited) break; } catch { } }
      Thread.Sleep(100);
    }
    Automation.RemoveAllEventHandlers();
    // Typing can outrun the events: report the last edited field's final text once more.
    var last = LastValueElement;
    if (last != null) { try { EmitValue(last, null); } catch { } }
    Emit("{\"kind\":\"stop\",\"ts\":" + Now() + "}");
  }
}
'@

[HealwrightRecorder]::Run($App, $Arguments, $Window, $Seconds)
exit [Environment]::ExitCode
