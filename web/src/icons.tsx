import {
  Accessibility, Activity, AppWindow, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Ban, Bandage, Bell, Bot, Brain, Bug, CalendarClock, Camera, Check, ChevronDown, ChevronLeft,
  ChevronRight, CircleDot, Clock, CloudOff, Compass, Copy, Cpu, Download, Ellipsis, EyeOff, FileCode, FileText, FlaskConical, FolderGit2, Gauge, Globe, Hand, HeartPulse, History, Keyboard, Laptop, LayoutDashboard,
  Lightbulb, Link, ListChecks, ListVideo, Lock, MessageSquare, Monitor, MousePointer2, MousePointerClick, Move, MoveVertical, Network, NotebookPen, Package, PanelLeft, Paperclip, Pause, Pencil, Play,
  Plug, Puzzle, Rocket, RotateCw, ScrollText, Server, Settings2, ShieldCheck, SkipForward, SlidersHorizontal, Smartphone, Sparkles, Square, SquareCheck, SquareDashed, Stethoscope, Target,
  TextCursorInput, Trash2, TriangleAlert, User, Users, Webhook, Workflow, X, Zap, CornerDownLeft, List, Eraser, Menu, BookOpen, Megaphone, Flag, Sun, Moon, SunMoon, Table2, Upload, type LucideIcon,
} from 'lucide-react';

/**
 * Every icon in the studio, by what it means rather than by what it looks like,
 * so the same idea always gets the same picture. Icons are drawn in the text
 * colour and are decoration: the words next to them (or the button's
 * aria-label) carry the meaning.
 */
const ICONS = {
  // pages
  start: Rocket, planner: Brain, tests: ListChecks, studio: CircleDot, runs: History, scripts: FlaskConical, dashboard: LayoutDashboard, ci: Workflow, bugs: Bug,
  data: Table2, environments: Globe, flows: Puzzle, network: Network, grid: Server, exceptions: Zap, defects: NotebookPen, logs: ScrollText, monitors: Activity, ai: Cpu, agents: Bot,
  readiness: Flag, features: SlidersHorizontal, mcp: Plug, export: FileCode, tour: Compass, alerts: Bell, members: Users,
  // actions
  play: Play, pause: Pause, stop: Square, record: CircleDot, back: ArrowLeft, forward: ArrowRight, up: ArrowUp, down: ArrowDown, reload: RotateCw, prev: ChevronLeft, next: ChevronRight,
  close: X, remove: X, more: Ellipsis, chevron: ChevronDown, edit: Pencil, copy: Copy, trash: Trash2, download: Download, upload: Upload, camera: Camera, menu: Menu, panel: PanelLeft, settings: Settings2,
  day: Sun, night: Moon, autoTheme: SunMoon,
  link: Link, hide: EyeOff, pass: SkipForward, replay: Play, replayFrom: ListVideo, disable: Ban, comment: MessageSquare,
  // things and states
  warn: TriangleAlert, check: Check, sparkle: Sparkles, doctor: Stethoscope, heal: Bandage, pulse: HeartPulse, user: User, lock: Lock, desktop: Monitor, phone: Smartphone, windows: AppWindow, laptop: Laptop,
  idea: Lightbulb, shield: ShieldCheck, clock: Clock, calendar: CalendarClock, megaphone: Megaphone, package: Package, git: FolderGit2, pdf: FileText, text: FileText, wiki: BookOpen, attach: Paperclip, a11y: Accessibility,
  gauge: Gauge, webhook: Webhook, offline: CloudOff,
  // recorded steps
  navigate: Globe, click: MousePointerClick, keyboard: Keyboard, enter: CornerDownLeft, type: TextCursorInput, clear: Eraser, select: List, tick: SquareCheck, untick: SquareDashed, scroll: MoveVertical, drag: Move,
  hand: Hand, target: Target, pointer: MousePointer2,
} satisfies Record<string, LucideIcon>;
export type IconName = keyof typeof ICONS;

/** Sized in em by default, so an icon matches the text it sits in. */
export function Icon({ name, size = '1.15em', className = '' }: { name: IconName; size?: number | string; className?: string }) {
  const I = ICONS[name];
  const solid = name === 'play' || name === 'stop' || name === 'pause';
  return <I aria-hidden width={size} height={size} strokeWidth={1.75} fill={solid ? 'currentColor' : 'none'} className={`inline-block shrink-0 align-[-0.18em] ${className}`} />;
}

/** The healwright mark: a line that broke and was mended. */
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg aria-hidden width={size} height={size} viewBox="0 0 24 24" className="shrink-0">
      <rect width="24" height="24" rx="6.5" className="fill-slate-900" />
      <path d="M4.5 15.5 9 11M15 13l4.5-4.5" fill="none" stroke="var(--color-white)" strokeWidth="2.4" strokeLinecap="round" />
      <path d="m9.6 14.4 4.8-4.8" fill="none" className="stroke-emerald-400" strokeWidth="2.4" strokeLinecap="round" strokeDasharray="0.1 3.3" />
    </svg>
  );
}
