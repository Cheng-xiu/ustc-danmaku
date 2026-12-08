// 游戏模式与扩展开关位（契约 §5、§6）。
export declare const FLAG_PERKS: 1;
export declare const FLAG_REINFORCE: 2;
export declare const FLAG_STUDENT_NN: 4;
export declare const FLAGS_MASK: 7;

export declare const MODE_CLASSIC: 'classic';
export declare const MODE_STANDARD: 'standard';
export declare const MODE_DAILY: 'daily';
export declare const MODE_DUEL: 'duel';
export declare const MODE_GALLERY: 'gallery';
export declare const MODE_TUTORIAL: 'tutorial';

export type GameMode = 'classic' | 'standard' | 'daily' | 'duel' | 'gallery' | 'tutorial';

export declare const MODES: readonly GameMode[];
export declare const FIXED_FIELD: Readonly<{ width: 960; height: 720 }>;

export declare function isMode(value: unknown): value is GameMode;
export declare function isValidFlags(flags: unknown): flags is number;
export declare function flagNames(flags: number): string[];
