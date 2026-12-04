import type { LucideIcon } from 'lucide-react';
import {
  HandCoins,
  Utensils,
  HeartPulse,
  GraduationCap,
  Scale,
  Droplets,
  Zap,
  Briefcase,
  Factory,
  Equal,
  Building2,
  Recycle,
  CloudSun,
  Waves,
  Trees,
  Landmark,
  Handshake
} from 'lucide-react';
import { BudgetItem } from '../types';

export interface SDGDefinition {
  id: number;
  number: number;
  name: string;
  color: string;
  textColor?: string;
  iconKey: string;
  icon: LucideIcon;
}

export interface SDGSummaryRow {
  id: number;
  number: number;
  name: string;
  color: string;
  icon: string;
  project_count: number;
  total_budget: number;
  approved_project_count: number;
  approved_budget: number;
}

export interface SDGDashboardSummary {
  year: number | null;
  overallTotalProjects: number;
  overallTotalBudget: number;
  alignedProjectsCount: number;
  alignedBudgetTotal: number;
  activeSdgsCount: number;
  approvedTotalProjects: number;
  approvedTotalBudget: number;
  approvedAlignedProjectsCount: number;
  approvedAlignedBudgetTotal: number;
  approvedActiveSdgsCount: number;
  sdgs: SDGSummaryRow[];
}

export interface BudgetItemWithSDGs extends BudgetItem {
  sdgs?: Array<{
    id: number;
    number: number;
    name: string;
    color: string;
    icon: string;
  }>;
  sdg_ids?: number[];
}

export const UN_SDGS: SDGDefinition[] = [
  { id: 1, number: 1, name: 'No Poverty', color: '#E5243B', iconKey: 'HandCoins', icon: HandCoins },
  { id: 2, number: 2, name: 'Zero Hunger', color: '#DDA63A', iconKey: 'Utensils', icon: Utensils },
  { id: 3, number: 3, name: 'Good Health and Well-being', color: '#4C9F38', iconKey: 'HeartPulse', icon: HeartPulse },
  { id: 4, number: 4, name: 'Quality Education', color: '#C5192D', iconKey: 'GraduationCap', icon: GraduationCap },
  { id: 5, number: 5, name: 'Gender Equality', color: '#FF3A21', iconKey: 'Scale', icon: Scale },
  { id: 6, number: 6, name: 'Clean Water and Sanitation', color: '#26BDE2', iconKey: 'Droplets', icon: Droplets },
  { id: 7, number: 7, name: 'Affordable and Clean Energy', color: '#FCC30B', textColor: '#1F2937', iconKey: 'Zap', icon: Zap },
  { id: 8, number: 8, name: 'Decent Work and Economic Growth', color: '#A21942', iconKey: 'Briefcase', icon: Briefcase },
  { id: 9, number: 9, name: 'Industry, Innovation and Infrastructure', color: '#FD6925', iconKey: 'Factory', icon: Factory },
  { id: 10, number: 10, name: 'Reduced Inequalities', color: '#DD1367', iconKey: 'Equal', icon: Equal },
  { id: 11, number: 11, name: 'Sustainable Cities and Communities', color: '#FD9D24', textColor: '#1F2937', iconKey: 'Building2', icon: Building2 },
  { id: 12, number: 12, name: 'Responsible Consumption and Production', color: '#BF8B2E', iconKey: 'Recycle', icon: Recycle },
  { id: 13, number: 13, name: 'Climate Action', color: '#3F7E44', iconKey: 'CloudSun', icon: CloudSun },
  { id: 14, number: 14, name: 'Life Below Water', color: '#0A97D9', iconKey: 'Waves', icon: Waves },
  { id: 15, number: 15, name: 'Life on Land', color: '#56C02B', iconKey: 'Trees', icon: Trees },
  { id: 16, number: 16, name: 'Peace, Justice and Strong Institutions', color: '#00689D', iconKey: 'Landmark', icon: Landmark },
  { id: 17, number: 17, name: 'Partnerships for the Goals', color: '#19486A', iconKey: 'Handshake', icon: Handshake }
];

const SDG_MAP = new Map<number, SDGDefinition>(UN_SDGS.map(s => [s.id, s]));

export function getSdgMeta(id: number): SDGDefinition | undefined {
  return SDG_MAP.get(Number(id));
}

export function formatSdgLabel(id: number, short = false): string {
  const sdg = getSdgMeta(id);
  if (!sdg) return `SDG ${id}`;
  return short ? `SDG ${sdg.number}` : `SDG ${sdg.number} – ${sdg.name}`;
}
