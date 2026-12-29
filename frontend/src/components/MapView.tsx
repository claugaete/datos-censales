import type { Layer, MapViewState, PickingInfo } from '@deck.gl/core';
import { DeckGL } from '@deck.gl/react';
import { CompassWidget } from '@deck.gl/widgets';
import type { MjolnirPointerEvent } from 'mjolnir.js';
import type { MapRef } from 'react-map-gl/maplibre';
import {
    useLayoutEffect,
    useRef,
    useState,
    useCallback,
    useEffect,
    useMemo,
} from 'react';
import Map, { StyleSpecification } from 'react-map-gl/maplibre';
import chroma, { Scale } from 'chroma-js';

import { numberToString, getBivariateColor } from '../utils/mapFormatters';
import basemapStyle from '../../data/style.json';
import {
    BivariateBins,
    BivariateDataPoint,
    Legend,
    TableType,
    ViewType,
} from '../types';

// definiciones de colores para la visualización
export const scale: Scale = chroma.scale('Viridis');
export const NAN_COLOR: [number, number, number] = [0, 0, 0];
export const BIVARIATE_COLORS: string[][] = [
    ['#e8e8e8', '#ace4e4', '#5ac8c8'],
    ['#dfb0d6', '#a5add3', '#5698b9'],
    ['#be64ac', '#8c62aa', '#3b4994'],
] as const;

// mapeo de cada tipo de vista con el texto a mostrar en la leyenda
const LEGEND_LABELS: Record<ViewType, Record<TableType, string>> = {
    conteo: {
        personas: 'Población filtrada (hab.)',
        hogares: 'Hogares filtrados',
        viviendas: 'Viviendas filtradas',
    },
    densidad: {
        personas: 'Densidad (hab./km²)',
        hogares: 'Densidad (hog./km²)',
        viviendas: 'Densidad (viv./km²)',
    },
    porcentaje: {
        personas: 'Porcentaje de población total',
        hogares: 'Porcentaje de hogares totales',
        viviendas: 'Porcentaje de viviendas totales',
    },
};

const BIVARIATE_LEGEND_POINT_RADIUS = 3;
const BIVARIATE_LEGEND_HOVER_RADIUS = 7;
const BIVARIATE_LEGEND_HIT_RADIUS = BIVARIATE_LEGEND_POINT_RADIUS + 3;

export type TooltipContent = {
    title: string;
    sections: {
        title?: string;
        rows: { label: string; value: string }[];
    }[];
};

export type Tooltip = TooltipContent & {
    x: number;
    y: number;
};

type MapViewProps = {
    viewport: MapViewState;
    layers: Layer[];
    legend: Legend;
    bivariateData: BivariateDataPoint[];
    view: ViewType;
    table: TableType;
    scale: Scale;
    /** Tooltip mostrado al hacer hover en una de las manzanas/celdas del
     * mapa. */
    tooltip?: Tooltip;
    /** ID del objeto en el cual se está haciendo hover (ya sea en el mapa o
     * en la leyenda). */
    hoveredId?: string;
    /** Posición en el mapa del objeto al cual se está haciendo hover. Esto
     * siempre es la posición del centroide en el mapa, incluso cuando el
     * hover viene desde la leyenda. */
    hoveredPosition?: [number, number];
    /** Contenido del tooltip cuando se hace hover en un punto de la leyenda
     * bivariada. No tiene posición incluida, pues el mouse no está en la
     * posición en la que se debería mostrar el tooltip. */
    hoveredTooltipFromLegend?: TooltipContent;
    onViewStateChange: (viewState: MapViewState) => void;
    onHover: (info: PickingInfo, event: MjolnirPointerEvent) => void;
    onBivariatePointHover: (id: string | undefined) => void;
};

/**
 * Atribución que va en la esquina inferior derecha del mapa.
 */
const mapAttribution = (
    <div className="pointer-events-auto absolute right-2 bottom-2 z-2 gap-2 rounded-xl bg-white px-2 py-1 text-[13px] shadow-sm">
        <a href="https://maplibre.org/" target="_blank" rel="noreferrer">
            MapLibre
        </a>
        &nbsp;|&nbsp;©&nbsp;
        <a href="https://carto.com/attributions" target="_blank" rel="noreferrer">
            CARTO
        </a>
        ,&nbsp;©&nbsp;
        <a
            href="https://www.openstreetmap.org/copyright"
            target="_blank"
            rel="noreferrer"
        >
            OpenStreetMap contributors
        </a>
    </div>
);

/**
 * Retorna una leyenda para una sola variable. Recibe el valor máximo a
 * mostrar en la leyenda, la vista que se está utilizando (para saber qué
 * descripción colocar), y la escala de colores.
 */
function UnivariateLegend({
    maxValue,
    view,
    table,
    scale,
}: {
    maxValue: number;
    view: ViewType;
    table: TableType;
    scale: Scale;
}) {
    return (
        <div
            aria-label="Leyenda univariada"
            className="pointer-events-auto absolute bottom-2 left-2 z-2 w-52 rounded-xl bg-white px-3 py-2 text-xs shadow-sm"
        >
            <div className="mb-1 font-medium">{LEGEND_LABELS[view][table]}</div>
            <div
                className="h-3 rounded-sm border border-gray-300"
                style={{
                    background: `linear-gradient(to right, ${scale.colors(20).join(', ')})`,
                }}
            />
            <div className="mt-1 flex justify-between text-gray-700">
                <span>{view === 'porcentaje' ? '0%' : '0'}</span>
                <span>
                    {view === 'porcentaje'
                        ? numberToString(maxValue, '%', 100)
                        : numberToString(maxValue)}
                </span>
            </div>
        </div>
    );
}

// crea el canvas (con las dimensiones correctas) y lo vacía
function setupCanvas(canvas: HTMLCanvasElement, width: number, height: number) {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    return ctx;
}

function BivariateLegend({
    bins,
    data,
    view,
    hoveredId,
    onPointHover,
}: {
    bins: BivariateBins;
    data: BivariateDataPoint[];
    view: ViewType;
    hoveredId?: string;
    onPointHover: (id: string | undefined) => void;
}) {
    const plotRef = useRef<HTMLDivElement>(null);
    const baseCanvasRef = useRef<HTMLCanvasElement>(null);
    const hoverCanvasRef = useRef<HTMLCanvasElement>(null);
    const lastHoverRef = useRef<string | undefined>(undefined);
    const [size, setSize] = useState({ w: 0, h: 0 });

    const formatBound = (value: number) =>
        view === 'porcentaje' ? numberToString(value, '%', 100) : numberToString(value);

    const xMax = bins.X[view][2] ?? 0;
    const yMax = bins.Y[view][2] ?? 0;

    // obtenemos puntos válidos (junto con su ID y su color), solo se vuelve a
    // computar si cambia el input
    const points = useMemo(() => {
        const xBins = bins.X[view];
        const yBins = bins.Y[view];
        return data.flatMap((record) => {
            const x = record.X?.[view];
            const y = record.Y?.[view];
            if (
                typeof x !== 'number' ||
                !Number.isFinite(x) ||
                typeof y !== 'number' ||
                !Number.isFinite(y)
            ) {
                return [];
            }
            return [
                {
                    id: (record.MANZENT ?? record.hex_id) as string | undefined,
                    x,
                    y,
                    color: chroma(
                        getBivariateColor(
                            x,
                            y,
                            xBins,
                            yBins,
                            BIVARIATE_COLORS,
                            NAN_COLOR,
                        ),
                    ).hex(),
                },
            ];
        });
    }, [data, bins, view]);

    // puntos con su posición en la leyenda, solo se recomputa si cambian los
    // puntos o la escala
    const placedPoints = useMemo(
        () =>
            points.map((p) => ({
                ...p,
                px: xMax > 0 ? (p.x / xMax) * size.w : 0,
                py: yMax > 0 ? size.h - (p.y / yMax) * size.h : size.h,
            })),
        [points, xMax, yMax, size],
    );

    // medir el área de la leyenda y guardar en `size`
    useEffect(
        () => {
            const elem = plotRef.current;
            if (!elem) return;
            const update = () => setSize({ w: elem.clientWidth, h: elem.clientHeight });
            update();
            const ro = new ResizeObserver(update);
            ro.observe(elem);
            return () => ro.disconnect();
        },
        // volver a correr cuando se genera la leyenda por primera vez
        [points.length > 0],
    );

    // capa estática: dibujamos todos los puntos
    useEffect(() => {
        const canvas = baseCanvasRef.current;
        if (!canvas || size.w === 0) return;
        const ctx = setupCanvas(canvas, size.w, size.h);
        ctx.globalAlpha = 0.8;
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(255,255,255,0.6)';
        for (const p of placedPoints) {
            ctx.beginPath();
            ctx.arc(p.px, p.py, BIVARIATE_LEGEND_POINT_RADIUS, 0, Math.PI * 2);
            ctx.fillStyle = p.color;
            ctx.fill();
            ctx.stroke();
        }
    }, [placedPoints, size]);

    // capa dinámica: solo redibuja el punto actualmente seleccionado
    useEffect(() => {
        const canvas = hoverCanvasRef.current;
        if (!canvas || size.w === 0) return;
        const ctx = setupCanvas(canvas, size.w, size.h);
        if (hoveredId === undefined) return;
        for (const p of placedPoints) {
            if (p.id !== hoveredId) continue;
            ctx.beginPath();
            ctx.arc(p.px, p.py, BIVARIATE_LEGEND_HOVER_RADIUS, 0, Math.PI * 2);
            ctx.fillStyle = p.color;
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#111827';
            ctx.stroke();
        }
    }, [hoveredId, placedPoints, size]);

    // hit-testing (modifica la ID seleccionada al pasar el mouse por encima)
    const handleMouseMove = useCallback(
        (e: React.MouseEvent<HTMLDivElement>) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const mx = e.clientX - rect.left;
            const my = e.clientY - rect.top;
            let bestId: string | undefined;
            let bestDist = BIVARIATE_LEGEND_HIT_RADIUS * BIVARIATE_LEGEND_HIT_RADIUS;
            for (const p of placedPoints) {
                const dx = p.px - mx;
                const dy = p.py - my;
                const d = dx * dx + dy * dy;
                if (d < bestDist) {
                    bestDist = d;
                    bestId = p.id;
                }
            }
            if (bestId !== lastHoverRef.current) {
                lastHoverRef.current = bestId;
                onPointHover(bestId);
            }
        },
        [placedPoints, onPointHover],
    );

    const handleMouseLeave = useCallback(() => {
        lastHoverRef.current = undefined;
        onPointHover(undefined);
    }, [onPointHover]);

    // información para el tooltip en la leyenda
    const hoveredPoint = useMemo(
        () =>
            hoveredId === undefined
                ? undefined
                : placedPoints.find((p) => p.id === hoveredId),
        [hoveredId, placedPoints],
    );

    if (points.length === 0) return null;

    return (
        <div
            aria-label="Leyenda bivariada"
            className="pointer-events-auto absolute bottom-2 left-2 z-2 w-60 rounded-xl bg-white px-3 py-2 text-xs shadow-sm"
        >
            <div className="mb-1 font-medium">Distribución de valores</div>
            <div className="flex items-start gap-0">
                <div className="relative flex h-40 w-12 shrink-0 flex-col justify-between text-right text-gray-700">
                    <span>{formatBound(yMax)}</span>
                    <span className="absolute top-1/2 right-1/4 -translate-y-1/2 -rotate-90 font-medium">
                        Y →
                    </span>
                    <span>{formatBound(0)}</span>
                </div>
                <div className="min-w-0 flex-1">
                    <div
                        ref={plotRef}
                        className="relative h-40 cursor-pointer border border-gray-400 bg-gray-50"
                        role="img"
                        aria-label="Gráfico de distribución"
                        onMouseMove={handleMouseMove}
                        onMouseLeave={handleMouseLeave}
                    >
                        <canvas
                            ref={baseCanvasRef}
                            className="absolute inset-0 h-full w-full"
                        />
                        <canvas
                            ref={hoverCanvasRef}
                            className="pointer-events-none absolute inset-0 h-full w-full"
                        />
                        {hoveredPoint && (
                            <div
                                className="pointer-events-none absolute z-10 rounded bg-gray-900 px-1.5 py-0.5 whitespace-nowrap text-white"
                                style={{
                                    left: hoveredPoint.px,
                                    top: hoveredPoint.py,
                                    transform: `translate(${
                                        hoveredPoint.px > size.w / 2 ? '-100%' : '0'
                                    }, ${hoveredPoint.py < size.h / 2 ? '12px' : 'calc(-100% - 12px)'})`,
                                }}
                            >
                                X: {formatBound(hoveredPoint.x)} · Y:{' '}
                                {formatBound(hoveredPoint.y)}
                            </div>
                        )}
                    </div>
                    <div className="mt-1 flex justify-between text-gray-700">
                        <span>{formatBound(0)}</span>
                        <span>X →</span>
                        <span>{formatBound(xMax)}</span>
                    </div>
                </div>
            </div>
        </div>
    );
}

export function MapView({
    viewport,
    layers,
    legend,
    bivariateData,
    view,
    table,
    scale,
    tooltip,
    hoveredId,
    hoveredPosition,
    hoveredTooltipFromLegend,
    onViewStateChange,
    onHover,
    onBivariatePointHover,
}: MapViewProps) {
    const mapRef = useRef<MapRef>(null);
    const tooltipRef = useRef<HTMLDivElement>(null);
    const [tooltipTop, setTooltipTop] = useState<number>();
    const [hoveredPositionOnScreen, setHoveredPositionOnScreen] = useState<{
        x: number;
        y: number;
    }>();

    useLayoutEffect(() => {
        if (!hoveredPosition) {
            setHoveredPositionOnScreen(undefined);
            return;
        }
        const map = mapRef.current;
        if (!map) return;
        const point = map.project(hoveredPosition);
        const bounds = map.getCanvas().getBoundingClientRect();
        if (
            bounds.width === 0 ||
            bounds.height === 0 ||
            point.x < 0 ||
            point.x > bounds.width ||
            point.y < 0 ||
            point.y > bounds.height
        ) {
            setHoveredPositionOnScreen(undefined);
            return;
        }
        setHoveredPositionOnScreen({
            x: bounds.left + point.x,
            y: bounds.top + point.y,
        });
    }, [hoveredPosition, viewport]);

    const activeTooltip = hoveredTooltipFromLegend
        ? hoveredPositionOnScreen
            ? {
                  ...hoveredTooltipFromLegend,
                  ...hoveredPositionOnScreen,
              }
            : undefined
        : tooltip;

    useLayoutEffect(() => {
        if (!activeTooltip) return;

        const updatePosition = () => {
            const height = tooltipRef.current?.getBoundingClientRect().height;
            if (height === undefined) return;

            const margin = 8;
            const below = activeTooltip.y + margin;
            const above = activeTooltip.y - height - margin;
            setTooltipTop(
                below + height <= window.innerHeight - margin
                    ? below
                    : Math.max(margin, above),
            );
        };

        updatePosition();
        window.addEventListener('resize', updatePosition);
        return () => window.removeEventListener('resize', updatePosition);
    }, [activeTooltip]);

    return (
        <div className="relative border-l border-t w-full h-full">
            <DeckGL
                controller={true}
                viewState={viewport}
                onViewStateChange={({ viewState }) => onViewStateChange(viewState)}
                layers={layers}
                onHover={onHover}
                widgets={[new CompassWidget({})]}
            >
                <Map
                    ref={mapRef}
                    attributionControl={false}
                    mapStyle={basemapStyle as StyleSpecification}
                />
            </DeckGL>
            {activeTooltip && (
                <div
                    ref={tooltipRef}
                    className="pointer-events-none fixed z-10 max-h-[calc(100vh-1rem)] max-w-72 overflow-y-auto rounded-xl border border-slate-200 bg-white/95 p-3 text-xs text-slate-700 shadow-lg"
                    style={{
                        left: activeTooltip.x + 8,
                        top: tooltipTop ?? activeTooltip.y + 8,
                    }}
                >
                    <div className="font-semibold text-slate-900">
                        {activeTooltip.title}
                    </div>
                    {activeTooltip.sections.map((section, sectionIndex) => (
                        <section
                            className={
                                section.title
                                    ? 'mt-2 border-t border-slate-200 pt-2'
                                    : ''
                            }
                            key={section.title ?? sectionIndex}
                        >
                            {section.title && (
                                <div className="mb-1 font-semibold text-slate-900">
                                    {section.title}
                                </div>
                            )}
                            {section.rows.map(({ label, value }) => (
                                <div
                                    className="flex justify-between gap-4 py-0.5"
                                    key={label}
                                >
                                    <span className="text-slate-500">{label}</span>
                                    <span className="text-right font-medium text-slate-900">
                                        {value}
                                    </span>
                                </div>
                            ))}
                        </section>
                    ))}
                </div>
            )}
            {'X' in legend ? (
                <BivariateLegend
                    bins={legend}
                    data={bivariateData}
                    view={view}
                    hoveredId={hoveredId}
                    onPointHover={onBivariatePointHover}
                />
            ) : (
                legend[view] && (
                    <UnivariateLegend
                        maxValue={legend[view]}
                        view={view}
                        table={table}
                        scale={scale}
                    />
                )
            )}
            {mapAttribution}
        </div>
    );
}
