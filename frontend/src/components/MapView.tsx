import type { Layer, MapViewState, PickingInfo } from '@deck.gl/core';
import { DeckGL } from '@deck.gl/react';
import { CompassWidget } from '@deck.gl/widgets';
import type { MjolnirPointerEvent } from 'mjolnir.js';
import { useLayoutEffect, useRef, useState } from 'react';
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
    tooltip?: Tooltip;
    hoveredId?: string;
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
    const formatBound = (value: number) =>
        view === 'porcentaje' ? numberToString(value, '%', 100) : numberToString(value);
    const points = data.flatMap((record, index) => {
        const x = record.X?.[view];
        const y = record.Y?.[view];
        return typeof x === 'number' &&
            Number.isFinite(x) &&
            typeof y === 'number' &&
            Number.isFinite(y)
            ? [{ index, x, y }]
            : [];
    });
    const xMax = bins.X[view][2] ?? 0;
    const yMax = bins.Y[view][2] ?? 0;

    if (points.length === 0) return null;

    return (
        <div
            aria-label="Leyenda bivariada"
            className="pointer-events-auto absolute bottom-2 left-2 z-2 w-60 rounded-xl bg-white px-3 py-2 text-xs shadow-sm"
        >
            <>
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
                            className="relative h-40 border border-gray-400 bg-gray-50"
                            role="img"
                            aria-label={'Gráfico de distribución'}
                        >
                            {points.map(({ index, x, y }) => {
                                const id = data[index].MANZENT ?? data[index].hex_id;
                                const isHovered = id !== undefined && id === hoveredId;
                                return (
                                    <span
                                        className="absolute h-1.5 w-1.5 -translate-x-1/2 translate-y-1/2 cursor-pointer rounded-full border border-white/60"
                                        key={`${index}-${x}-${y}`}
                                        title={`X: ${formatBound(x)}\nY: ${formatBound(y)}`}
                                        onMouseEnter={() => onPointHover(id)}
                                        onMouseLeave={() => onPointHover(undefined)}
                                        style={{
                                            bottom: `${(y / yMax) * 100}%`,
                                            left: `${(x / xMax) * 100}%`,
                                            backgroundColor: chroma(
                                                getBivariateColor(
                                                    x,
                                                    y,
                                                    bins.X[view],
                                                    bins.Y[view],
                                                    BIVARIATE_COLORS,
                                                    NAN_COLOR,
                                                ),
                                            ).hex(),
                                            opacity: isHovered ? 1 : 0.8,
                                            transform: `translate(-50%, 50%) scale(${isHovered ? 2.5 : 1})`,
                                            zIndex: isHovered ? 1 : 0,
                                            outline: isHovered
                                                ? '2px solid #111827'
                                                : undefined,
                                        }}
                                    />
                                );
                            })}
                        </div>
                        <div className="mt-1 flex justify-between text-gray-700">
                            <span>{formatBound(0)}</span>
                            <span>X →</span>
                            <span>{formatBound(xMax)}</span>
                        </div>
                    </div>
                </div>
            </>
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
    onViewStateChange,
    onHover,
    onBivariatePointHover,
}: MapViewProps) {
    const tooltipRef = useRef<HTMLDivElement>(null);
    const [tooltipTop, setTooltipTop] = useState<number>();

    useLayoutEffect(() => {
        if (!tooltip) return;

        const updatePosition = () => {
            const height = tooltipRef.current?.getBoundingClientRect().height;
            if (height === undefined) return;

            const margin = 8;
            const below = tooltip.y + margin;
            const above = tooltip.y - height - margin;
            setTooltipTop(
                below + height <= window.innerHeight - margin
                    ? below
                    : Math.max(margin, above),
            );
        };

        updatePosition();
        window.addEventListener('resize', updatePosition);
        return () => window.removeEventListener('resize', updatePosition);
    }, [tooltip]);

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
                    attributionControl={false}
                    mapStyle={basemapStyle as StyleSpecification}
                />
            </DeckGL>
            {tooltip && (
                <div
                    ref={tooltipRef}
                    className="pointer-events-none fixed z-10 max-h-[calc(100vh-1rem)] max-w-72 overflow-y-auto rounded-xl border border-slate-200 bg-white/95 p-3 text-xs text-slate-700 shadow-lg"
                    style={{
                        left: tooltip.x + 8,
                        top: tooltipTop ?? tooltip.y + 8,
                    }}
                >
                    <div className="font-semibold text-slate-900">{tooltip.title}</div>
                    {tooltip.sections.map((section, sectionIndex) => (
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
