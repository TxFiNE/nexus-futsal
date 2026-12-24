import type { Language } from '../types';

export interface TranslationDict {
  title: string;
  subtitle: string;
  platformBadge: string;
  quickMatch: string;
  tournament: string;
  training: string;
  settings: string;
  playNow: string;
  back: string;
  startMatch: string;
  resume: string;
  restart: string;
  mainMenu: string;
  teamSelectTitle: string;
  homeTeam: string;
  awayTeam: string;
  customColors: string;
  primaryColor: string;
  secondaryColor: string;
  resetColors: string;
  matchDuration: string;
  difficulty: string;
  easy: string;
  normal: string;
  hard: string;
  minutes: string;
  paused: string;
  matchResults: string;
  victory: string;
  defeat: string;
  draw: string;
  rematch: string;
  nextMatch: string;
  shots: string;
  passes: string;
  tackles: string;
  possession: string;
  settingsTitle: string;
  graphicsQuality: string;
  low: string;
  medium: string;
  high: string;
  musicVolume: string;
  sfxVolume: string;
  languageLabel: string;
  controlsTitle: string;
  ctrlMove: string;
  ctrlShoot: string;
  ctrlPass: string;
  ctrlSprint: string;
  ctrlSwitch: string;
  ctrlPause: string;
  goalBanner: string;
  replayBadge: string;
  skipReplay: string;
  kickoff: string;
  fullTime: string;
  tournamentTitle: string;
  semifinals: string;
  finalRound: string;
  champion: string;
  eliminated: string;
  newTournament: string;
  trainingMode: string;
  trainingHint: string;
  targetsHit: string;
  btnShoot: string;
  btnPass: string;
  btnSprint: string;
  btnSwitch: string;
  stamina: string;
  loadingArena: string;
  hintDesktop: string;
  hintMobile: string;
}

export const TRANSLATIONS: Record<Language, TranslationDict> = {
  en: {
    title: 'NEXUS FOOTBALL',
    subtitle: '11v11 FOOTBALL STADIUM',
    platformBadge: 'NEXUS EDITION',
    quickMatch: 'PLAY QUICK MATCH',
    tournament: 'TOURNAMENT',
    training: 'TRAINING',
    settings: 'SETTINGS',
    playNow: 'PLAY NOW',
    back: 'BACK',
    startMatch: 'KICK OFF',
    resume: 'RESUME',
    restart: 'RESTART MATCH',
    mainMenu: 'MAIN MENU',
    teamSelectTitle: 'MATCH SETUP',
    homeTeam: 'YOUR CLUB',
    awayTeam: 'OPPONENT',
    customColors: 'KIT COLORS',
    primaryColor: 'PRIMARY',
    secondaryColor: 'ACCENT',
    resetColors: 'RESET',
    matchDuration: 'MATCH LENGTH',
    difficulty: 'AI LEVEL',
    easy: 'ROOKIE',
    normal: 'PRO',
    hard: 'ELITE',
    minutes: 'MIN',
    paused: 'MATCH PAUSED',
    matchResults: 'FULL TIME',
    victory: 'VICTORY',
    defeat: 'DEFEAT',
    draw: 'DRAW',
    rematch: 'REMATCH',
    nextMatch: 'NEXT ROUND',
    shots: 'SHOTS',
    passes: 'PASSES',
    tackles: 'TACKLES',
    possession: 'POSSESSION',
    settingsTitle: 'SETTINGS',
    graphicsQuality: 'GRAPHICS',
    low: 'LOW',
    medium: 'MEDIUM',
    high: 'HIGH',
    musicVolume: 'MUSIC',
    sfxVolume: 'SOUND FX',
    languageLabel: 'LANGUAGE',
    controlsTitle: 'CONTROLS',
    ctrlMove: 'WASD / Arrows — Move',
    ctrlShoot: 'SPACE — Shoot (hold to power)',
    ctrlPass: 'X — Pass / Tackle',
    ctrlSprint: 'SHIFT — Sprint',
    ctrlSwitch: 'C — Switch Player',
    ctrlPause: 'ESC / P — Pause',
    goalBanner: 'GOAL!',
    replayBadge: 'NEXUS REPLAY',
    skipReplay: 'PRESS SPACE OR TAP TO SKIP',
    kickoff: 'KICK OFF',
    fullTime: 'FULL TIME',
    tournamentTitle: 'NEXUS CUP',
    semifinals: 'SEMIFINALS',
    finalRound: 'GRAND FINAL',
    champion: 'NEXUS CUP CHAMPION!',
    eliminated: 'KNOCKED OUT',
    newTournament: 'NEW TOURNAMENT',
    trainingMode: 'TRAINING ARENA',
    trainingHint: 'PRACTICE DRIBBLING, PASSING & SHOOTING ON TARGET',
    targetsHit: 'GOALS SCORED',
    btnShoot: 'SHOOT',
    btnPass: 'PASS',
    btnSprint: 'SPRINT',
    btnSwitch: 'SWITCH',
    stamina: 'STAMINA',
    loadingArena: 'PREPARING ARENA...',
    hintDesktop: 'WASD Move · SPACE Shoot · X Pass/Tackle · SHIFT Sprint · C Switch',
    hintMobile: 'Left Stick Move · Right Buttons Shoot / Pass / Sprint / Switch',
  },
  fa: {
    title: 'نکسوس فوتبال',
    subtitle: 'نسخه سالنی ۵ به ۵',
    platformBadge: 'اختصاصی نکسوس پلی',
    quickMatch: 'مسابقه سریع',
    tournament: 'تورنمنت',
    training: 'تمرین آزاد',
    settings: 'تنظیمات',
    playNow: 'شروع بازی',
    back: 'بازگشت',
    startMatch: 'شروع مسابقه',
    resume: 'ادامه بازی',
    restart: 'شروع مجدد',
    mainMenu: 'منوی اصلی',
    teamSelectTitle: 'تنظیمات مسابقه',
    homeTeam: 'تیم شما',
    awayTeam: 'تیم حریف',
    customColors: 'رنگ لباس',
    primaryColor: 'رنگ اصلی',
    secondaryColor: 'رنگ دوم',
    resetColors: 'بازنشانی',
    matchDuration: 'زمان مسابقه',
    difficulty: 'سطح هوش مصنوعی',
    easy: 'مبتدی',
    normal: 'حرفه‌ای',
    hard: 'نخبه',
    minutes: 'دقیقه',
    paused: 'توقف بازی',
    matchResults: 'پایان مسابقه',
    victory: 'پیروزی',
    defeat: 'شکست',
    draw: 'تساوی',
    rematch: 'مسابقه مجدد',
    nextMatch: 'مرحله بعد',
    shots: 'شوت‌ها',
    passes: 'پاس‌ها',
    tackles: 'تکل‌ها',
    possession: 'مالکیت توپ',
    settingsTitle: 'تنظیمات',
    graphicsQuality: 'کیفیت گرافیک',
    low: 'پایین',
    medium: 'متوسط',
    high: 'بالا',
    musicVolume: 'موسیقی',
    sfxVolume: 'جلوه‌های صوتی',
    languageLabel: 'زبان بازی',
    controlsTitle: 'کنترل‌ها',
    ctrlMove: 'WASD / جهت‌ها — حرکت بازیکن',
    ctrlShoot: 'SPACE — شوت (نگه دارید برای قدرت)',
    ctrlPass: 'X — پاس / توپ‌گیری',
    ctrlSprint: 'SHIFT — دویدن سریع',
    ctrlSwitch: 'C — تعویض بازیکن',
    ctrlPause: 'ESC / P — توقف',
    goalBanner: 'گل!',
    replayBadge: 'بازپخش نکسوس',
    skipReplay: 'برای رد کردن SPACE بزنید یا لمس کنید',
    kickoff: 'شروع نیمه',
    fullTime: 'پایان وقت',
    tournamentTitle: 'جام نکسوس',
    semifinals: 'نیمه‌نهایی',
    finalRound: 'فینال بزرگ',
    champion: 'قهرمان جام نکسوس!',
    eliminated: 'حذف از تورنمنت',
    newTournament: 'تورنمنت جدید',
    trainingMode: 'سالن تمرین',
    trainingHint: 'دریبل، پاس و شوت به سمت دروازه را تمرین کنید',
    targetsHit: 'گل‌های تمرین',
    btnShoot: 'شوت',
    btnPass: 'پاس',
    btnSprint: 'سرعت',
    btnSwitch: 'تعویض',
    stamina: 'انرژی',
    loadingArena: 'در حال آماده‌سازی سالن...',
    hintDesktop: 'WASD حرکت · SPACE شوت · X پاس/تکل · SHIFT سرعت · C تعویض',
    hintMobile: 'جوی‌استیک چپ حرکت · دکمه‌های راست شوت / پاس / سرعت / تعویض',
  },
};

export function t(lang: Language, key: keyof TranslationDict): string {
  return TRANSLATIONS[lang][key] ?? TRANSLATIONS.en[key];
}
