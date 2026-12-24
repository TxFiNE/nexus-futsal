import type { TeamConfig } from '../types';

export const TEAMS: TeamConfig[] = [
  {
    id: 'nexus_strikers',
    name: 'NEXUS STRIKERS',
    nameFa: 'نکسوس استرایکرز',
    shortName: 'NXS',
    primaryColor: '#E11D48',
    secondaryColor: '#11131A',
    gkColor: '#F59E0B',
    rating: 88,
    rosterNames: ['K. VANCE', 'R. SILVA', 'M. AZARI', 'D. CHEN', 'A. KOVACS'],
  },
  {
    id: 'obsidian_fc',
    name: 'OBSIDIAN FC',
    nameFa: 'ابسیدین اف‌سی',
    shortName: 'OBS',
    primaryColor: '#E2E8F0',
    secondaryColor: '#1E2433',
    gkColor: '#38BDF8',
    rating: 85,
    rosterNames: ['L. MOREAU', 'S. PARK', 'T. RICHTER', 'N. FARHADI', 'J. COSTA'],
  },
  {
    id: 'crimson_pulse',
    name: 'CRIMSON PULSE',
    nameFa: 'کریمسون پالس',
    shortName: 'CRP',
    primaryColor: '#DC2626',
    secondaryColor: '#F8FAFC',
    gkColor: '#A855F7',
    rating: 87,
    rosterNames: ['E. ROSSI', 'H. MORADI', 'V. NOVAK', 'C. DIAZ', 'O. LIND'],
  },
  {
    id: 'cyber_united',
    name: 'CYBER UNITED',
    nameFa: 'سایبر یونایتد',
    shortName: 'CYB',
    primaryColor: '#06B6D4',
    secondaryColor: '#0F172A',
    gkColor: '#F43F5E',
    rating: 86,
    rosterNames: ['Y. SATO', 'B. HADDAD', 'F. ALVES', 'P. WEBER', 'K. OSEI'],
  },
  {
    id: 'neon_vipers',
    name: 'NEON VIPERS',
    nameFa: 'نئون وایپرز',
    shortName: 'NVP',
    primaryColor: '#10B981',
    secondaryColor: '#0B1714',
    gkColor: '#FB923C',
    rating: 84,
    rosterNames: ['G. SANTOS', 'A. RAHIMI', 'I. PETROV', 'M. COLE', 'R. DUARTE'],
  },
  {
    id: 'ironclad',
    name: 'IRONCLAD',
    nameFa: 'آیرون‌کلد',
    shortName: 'IRN',
    primaryColor: '#F59E0B',
    secondaryColor: '#1C1917',
    gkColor: '#6366F1',
    rating: 83,
    rosterNames: ['W. VOGEL', 'S. KARIMI', 'D. MENDEZ', 'L. KERR', 'T. NAKAMURA'],
  },
];

export const COLOR_SWATCHES = [
  '#E11D48',
  '#DC2626',
  '#F97316',
  '#F59E0B',
  '#10B981',
  '#06B6D4',
  '#3B82F6',
  '#8B5CF6',
  '#EC4899',
  '#F8FAFC',
  '#94A3B8',
  '#11131A',
];

export function getTeamById(id: string): TeamConfig {
  return TEAMS.find((t) => t.id === id) ?? TEAMS[0];
}
