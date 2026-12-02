const DATA_TYPES = ['manzent', 'h3_comuna', 'h3_conurbacion'] as const;

/**
 * Tipo de dato que se puede solicitar a nivel de comuna/conurbación.
 */
export type DataType = (typeof DATA_TYPES)[number];
export function isDataType(value: unknown): value is DataType {
    return (
        typeof value === 'string' && DATA_TYPES.some((dataType) => dataType === value)
    );
}

const VIEW_TYPES = ['conteo', 'densidad', 'porcentaje'] as const;

/**
 * Vistas posibles para los datos solicitados.
 */
export type ViewType = (typeof VIEW_TYPES)[number];
export function isView(value: unknown): value is ViewType {
    return typeof value === 'string' && VIEW_TYPES.some((view) => view === value);
}

const TABLE_TYPES = ['personas', 'hogares', 'viviendas'] as const;

/**
 * Tablas posibles a solicitar.
 */
export type TableType = (typeof TABLE_TYPES)[number];
export function isTable(value: unknown): value is TableType {
    return typeof value === 'string' && TABLE_TYPES.some((table) => table === value);
}

/**
 * Valor máximo de cada vista posible en los datos solicitados.
 */
export type UnivariateMaxValues = Record<ViewType, number>;
export const UNIVARIATE_MAX_VALUES_DEFAULT: UnivariateMaxValues = {
    conteo: 0,
    densidad: 0,
    porcentaje: 0,
};

/**
 * Rangos para cada una de las variables (en el caso bivariado), para cada
 * vista posible en los datos solicitados.
 */
export type BivariateBins = {
    X: Record<ViewType, [number, number, number]>;
    Y: Record<ViewType, [number, number, number]>;
};
export const BIVARIATE_BINS_DEFAULT: BivariateBins = {
    X: {
        conteo: [0, 0, 0],
        densidad: [0, 0, 0],
        porcentaje: [0, 0, 0],
    },
    Y: {
        conteo: [0, 0, 0],
        densidad: [0, 0, 0],
        porcentaje: [0, 0, 0],
    },
};

export type BivariateDataPoint = {
    MANZENT?: string;
    hex_id?: string;
    X?: Record<ViewType, number | null>;
    Y?: Record<ViewType, number | null>;
};

export type Legend = UnivariateMaxValues | BivariateBins;

/**
 * Filtros para los datos recibidos.
 */
export type Filter = {
    variable: string;
    catX: string;
    catY?: string;
};
