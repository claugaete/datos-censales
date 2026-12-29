import { createFileRoute, useNavigate, useSearch } from '@tanstack/react-router';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GeoJsonLayer } from '@deck.gl/layers';
import { H3HexagonLayer, MVTLayer } from '@deck.gl/geo-layers';
import { WebMercatorViewport, LinearInterpolator, MapViewState } from '@deck.gl/core';
import type { PickingInfo } from '@deck.gl/core';
import type { MjolnirPointerEvent } from 'mjolnir.js';
import { cellToLatLng } from 'h3-js';
import { centroid } from '@turf/turf';
import '@deck.gl/widgets/stylesheet.css';
import { FlatGeobufLoader } from '@loaders.gl/flatgeobuf';
import toast from 'react-hot-toast';

import {
    numberToString,
    tableToAbbreviation,
    getBivariateColor,
    getUnivariateColor,
} from '../utils/mapFormatters';
import { Form } from '../components/Form';
import {
    scale,
    NAN_COLOR,
    BIVARIATE_COLORS,
    MapView,
    type Tooltip,
} from '../components/MapView';
import { setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import {
    DataType,
    TableType,
    isTable,
    UNIVARIATE_MAX_VALUES_DEFAULT,
    BIVARIATE_BINS_DEFAULT,
    UnivariateMaxValues,
    BivariateBins,
    Legend,
    ViewType,
    isDataType,
    isView,
    Filter,
} from '../types';
setWorkerUrl(workerUrl);

/**
 * Todos los campos de una consulta a la aplicación (campos base + filtros).
 */
type DataSearch = {
    dataType?: DataType;
    placeName?: string;
    view?: ViewType;
    table?: TableType;
    filter: string[];
};

/**
 * Asocia a cada región con sus comunas/conurbaciones.
 */
type PlacesByRegion = Record<string, string[]>;

/**
 * Asocia a cada variable con sus categorías (valores posibles).
 */
type VariablesList = Record<TableType, Record<string, string[]>>;
const MAX_FILTERS = 2;

/**
 * Bounding box de un polígono.
 */
type Bbox = {
    minx: number;
    miny: number;
    maxx: number;
    maxy: number;
};

/**
 *  Datos asociados a cada manzana/entidad/celda.
 */
type DataRecord = {
    MANZENT?: string;
    hex_id?: string;
    poblacion: number;
    hogares: number;
    viviendas: number;
    area: number;
    conteo?: number;
    densidad?: number;
    porcentaje?: number | null;
    X?: {
        conteo: number;
        densidad: number;
        porcentaje: number | null;
    };
    Y?: {
        conteo: number;
        densidad: number;
        porcentaje: number | null;
    };
};
/**
 * Arreglo de datos, conteniendo la información de una comuna/conurbación.
 */
type DataRecordsArray = DataRecord[];

/**
 * Mapeo que asocia cada ID (`MANZENT`/`hex_id`) con su DataRecord
 * correspondiente.
 */
type DataRecordsById = Record<string, DataRecord>;

/**
 * Información recibida al solicitar los datos de un lugar. Contiene el
 * arreglo correspondiente, junto con los valores asociados a la leyenda para
 * cada una de las tres columnas a visualizar.
 */
type DataRecordsWithLegend = {
    legend: Legend;
    data: DataRecordsArray;
};

/**
 * Revisa si el nombre de una comuna/conurbación es válido (pertenece a alguna región).
 *
 * @param placeName Nombre de la comuna.
 * @param placesByRegion Mapeo de cada región a sus lugares válidos.
 * @returns Si el nombre es válido o no.
 */
function isValidPlace(
    placeName: unknown,
    placesByRegion: PlacesByRegion,
): placeName is string {
    return (
        typeof placeName === 'string' &&
        Object.values(placesByRegion).some((places) => places.includes(placeName))
    );
}

function filterToString(filter: Filter) {
    return `${filter.variable}:${filter.catX}${filter.catY ? `:${filter.catY}` : ''}`;
}

function stringToFilter(filterString: string): Filter {
    const [variable, catX, catY] = filterString.split(':');
    if (!catX) {
        return { variable, catX: '' };
    }
    return catY ? { variable, catX, catY } : { variable, catX };
}

export const Route = createFileRoute('/')({
    component: HomeComponent,
    validateSearch: (search: Record<string, unknown>): DataSearch => {
        return {
            dataType: isDataType(search.dataType) ? search.dataType : undefined,
            placeName: (search.placeName as string) || undefined,
            view: isView(search.view) ? search.view : undefined,
            filter: Array.isArray(search.filter)
                ? search.filter
                : search.filter
                  ? [String(search.filter)]
                  : [],
        };
    },
});

function HomeComponent() {
    const {
        dataType: dataTypeParam,
        placeName,
        view: viewParam,
        table: tableParam,
        filter: filterParam,
    } = useSearch({ from: '/' });
    const filterParamKey = filterParam.join('\0');
    const filters = useMemo(() => {
        return (filterParamKey ? filterParamKey.split('\0') : []).map(stringToFilter);
    }, [filterParamKey]);
    const dataType = dataTypeParam ?? 'manzent';
    const view = viewParam ?? 'conteo';
    const table = tableParam ?? 'personas';
    const isBivariate = filters.length > 0 && filters.some((f) => f.catY !== undefined);

    const navigate = useNavigate();

    const [variablesList, setVariablesList] = useState<VariablesList>({
        personas: {},
        hogares: {},
        viviendas: {},
    });
    const [comunasByConurbacion, setComunasByConurbacion] = useState<
        Record<string, string[]>
    >({});
    const [comunasByRegion, setComunasByRegion] = useState<PlacesByRegion>({});
    const [conurbacionesByRegion, setConurbacionesByRegion] = useState<PlacesByRegion>(
        {},
    );
    const placesByRegion =
        dataType === 'h3_conurbacion' ? conurbacionesByRegion : comunasByRegion;
    const [dataRecordsArray, setDataRecordsArray] = useState<DataRecordsArray>([]);
    const [dataRecordsById, setDataRecordsById] = useState<DataRecordsById>({});
    const [dataAvailable, setDataAvailable] = useState(false);

    const [legend, setLegend] = useState(
        isBivariate ? BIVARIATE_BINS_DEFAULT : UNIVARIATE_MAX_VALUES_DEFAULT,
    );

    // campos del formulario
    const [selectedRegion, setSelectedRegion] = useState('');
    const [selectedPlace, setSelectedPlace] = useState<string>(placeName ?? '');
    const [selectedDataType, setSelectedDataType] = useState(dataType);
    const [selectedView, setSelectedView] = useState(view);
    const [selectedTable, setSelectedTable] = useState(table);
    const [selectedFilters, setSelectedFilters] = useState<Filter[]>(() =>
        Array.from(
            { length: MAX_FILTERS },
            (_, index) => filters[index] ?? { variable: '', catX: '' },
        ),
    );

    const [viewport, setViewport] = useState<MapViewState>({
        latitude: -40,
        longitude: -70,
        zoom: 3.5,
        bearing: 0,
        pitch: 0,
    });
    const [tooltip, setTooltip] = useState<Tooltip>();

    // id del objeto en el que se encuentra el mouse
    const [hoveredDataId, setHoveredDataId] = useState<string>();

    // indica si el objeto seleccionado está siendo seleccionado desde la
    // leyenda bivariada (el mouse está en el punto correspondiente), o si
    // está siendo seleccionado desde el mapa como tal
    const [hoveredFromLegend, setHoveredFromLegend] = useState(false);

    // posiciones de los centroides de cada manzent/celda, para mostrar el
    // tooltip en la manzent/celda al hacer hover en la leyenda
    const [manzentPositions, setManzentPositions] = useState<
        Record<string, [number, number]>
    >({});

    // referencia a la comuna/conurbación actual (sirve para determinar un
    // stale request cuando uno clickea una comuna mientras todavía se está
    // generando el request de una comuna anterior)
    const placeNameRef = useRef(placeName);
    placeNameRef.current = placeName;

    // reemplaza el nombre del lugar por undefined si en verdad no existe
    const validPlaceName = useMemo(() => {
        if (Object.keys(placesByRegion).length === 0) return undefined;

        return isValidPlace(placeName, placesByRegion) ? placeName : undefined;
    }, [placeName, placesByRegion]);

    // define las comunas actualmente utilizadas (para no mostrar sus
    // outlines)
    const usedComunas = useMemo(() => {
        if (dataType !== 'h3_conurbacion') return [placeName];
        return comunasByConurbacion[placeName ?? ''] ?? [];
    }, [placeName, comunasByConurbacion]);

    // obtenemos los mapeos
    useEffect(() => {
        fetch('/api/list/variables/')
            .then((response) => response.json())
            .then((data: VariablesList) => setVariablesList(data));
    }, []);
    useEffect(() => {
        fetch('/api/list/conurbaciones-comunas/')
            .then((response) => response.json())
            .then((data: Record<string, string[]>) => setComunasByConurbacion(data));
    }, []);
    useEffect(() => {
        fetch('/api/list/comunas/')
            .then((response) => response.json())
            .then((data: PlacesByRegion) => setComunasByRegion(data));
    }, []);
    useEffect(() => {
        fetch('/api/list/conurbaciones/')
            .then((response) => response.json())
            .then((data: PlacesByRegion) => setConurbacionesByRegion(data));
    }, []);

    // effect que realiza la carga de datos al clickear una comuna o cambiar
    // filtros
    useEffect(() => {
        // si el lugar no es válido, no cargamos datos
        if (!validPlaceName) {
            setSelectedPlace('');
            setSelectedRegion('');
            setDataRecordsArray([]);
            setDataRecordsById({});
            setDataAvailable(false);
            return;
        }

        // actualizamos los campos del form
        setSelectedPlace(validPlaceName);
        setSelectedDataType(dataType);
        setSelectedView(view);
        setSelectedTable(table);
        const matchingRegion = Object.entries(placesByRegion).find(([, places]) =>
            places.includes(validPlaceName),
        );
        setSelectedRegion(matchingRegion?.[0] ?? '');

        setLegend(isBivariate ? BIVARIATE_BINS_DEFAULT : UNIVARIATE_MAX_VALUES_DEFAULT);
        setDataAvailable(false);

        // obtenemos los datos solicitados (solamente si se tienen todos los
        // filtros necesarios)
        if (Object.values(filters).every((value) => value)) {
            const baseUrl =
                `/api/` +
                `${dataType === 'h3_conurbacion' ? 'conurbacion' : 'comuna'}/` +
                `${validPlaceName}/` +
                `${dataType === 'manzent' ? 'manzent' : 'h3'}-data/` +
                `${table}/`;
            const urlFilters = new URLSearchParams();
            filters.forEach((filter) =>
                urlFilters.append('filter', filterToString(filter)),
            );
            const promise = fetch(`${baseUrl}?${urlFilters.toString()}`)
                .then(async (response) => {
                    // si la response falla, no generamos datos
                    if (!response.ok) {
                        const err = await response.json();
                        throw new Error(err.message);
                    }
                    return response.json();
                })
                .then((dataWithLegend: DataRecordsWithLegend) => {
                    // si la request es stale, retornamos
                    if (!dataWithLegend || placeNameRef.current !== placeName) {
                        return;
                    }
                    const { legend, data } = dataWithLegend;

                    setLegend(legend);
                    setDataRecordsById(
                        Object.fromEntries(data.map((r) => [r.MANZENT ?? r.hex_id, r])),
                    );
                    setDataRecordsArray(data);
                    setDataAvailable(true);
                })
                .catch(({ message }: Error) => {
                    if (message === 'NoVarCat') {
                        toast.error('Alguna de las variables seleccionadas no existe');
                    } else if (message === 'NoData') {
                        toast.error('No se encontraron datos para el lugar');
                    } else if (message === 'NoCat') {
                        toast.error('Los filtros utilizados son excluyentes');
                    } else if (message === 'InvalidFilterLength') {
                        if (filters.length) {
                            toast.error('El número de filtros es incorrecto');
                        } else {
                            toast('Agrega filtros para poder ver información', {
                                icon: 'ℹ️',
                                id: 'NoFilters',
                            });
                        }
                    } else if (message === 'InvalidFilterContent') {
                        toast.error('Alguno de los filtros es inválido');
                    } else {
                        toast.error('Hubo un error en la carga de datos');
                    }
                });
            toast.promise(promise, {
                loading: 'Cargando datos...',
            });
        }
    }, [validPlaceName, dataType, view, table, filters, placesByRegion]);

    /**
     * Realiza un zoom a la bounding box solicitada.
     *
     * @param bbox Bounding box a la cual hacer zoom.
     * @param transitionDuration Duración de la transición (por defecto, 1.5
     * segundos).
     */
    function zoomToBbox(bbox: Bbox, transitionDuration: number = 1500) {
        const viewportWebMercator = new WebMercatorViewport({
            ...viewport,
            width: window.innerWidth,
            height: window.innerHeight,
        });
        const { longitude, latitude, zoom } = viewportWebMercator.fitBounds([
            [bbox.minx, bbox.miny],
            [bbox.maxx, bbox.maxy],
        ]);
        const newViewport: MapViewState = {
            ...viewport,
            longitude,
            latitude,
            zoom: zoom - 0.5,
            transitionInterpolator: new LinearInterpolator(),
            transitionDuration,
        };
        setViewport(newViewport);
    }

    // hacemos zoom a la comuna solicitada, solo si esta cambia (si cambian
    // los filtros o la vista, dejamos el viewport igual)
    useEffect(() => {
        if (!validPlaceName) return;

        fetch(
            `/api/${dataType === 'h3_conurbacion' ? 'conurbacion' : 'comuna'}/${validPlaceName}/bbox/`,
        )
            .then((response) => response.json())
            .then((bbox: Bbox) => {
                if (placeNameRef.current !== placeName) return;
                zoomToBbox(bbox);
            });
    }, [validPlaceName]);

    // si el nombre del lugar no es válido, redirigimos a la página sin
    // ningún lugar seleccionado
    useEffect(() => {
        if (Object.keys(placesByRegion).length === 0) return;

        if (!validPlaceName) {
            if (placeName) {
                toast.error('Selecciona un lugar válido.');
            }
            navigate({
                to: '/',
                replace: true,
                search: {
                    placeName: undefined,
                    dataType,
                    view,
                    table,
                    filter: selectedFilters
                        .filter((filter) => filter.variable && filter.catX)
                        .map(filterToString),
                },
            });
        }
    }, [validPlaceName, placesByRegion, navigate]);

    /**
     * Navega a la página con los parámetros solicitados, reemplazando
     * `dataType` y `view` con valores por defecto si los valores recibidos no
     * son válidos.
     */
    const handleSubmit = ({ placeName, dataType, view, table, filter }: DataSearch) => {
        navigate({
            to: '/',
            replace: true,
            search: {
                placeName,
                dataType: isDataType(dataType) ? dataType : 'manzent',
                view: isView(view) ? view : 'conteo',
                table: isTable(table) ? table : 'personas',
                filter,
            },
        });
    };

    /**
     * Envía el formulario con los parámetros seleccionados.
     */
    const handleFormSubmit = (event: React.SubmitEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (
            selectedPlace &&
            Object.values(selectedFilters).every(
                (filter) => filter.variable !== '' && filter.catX !== '',
            )
        ) {
            handleSubmit({
                placeName: selectedPlace,
                dataType: selectedDataType,
                view: selectedView,
                table: selectedTable,
                filter: selectedFilters.map(filterToString),
            });
        }
    };

    // al clickear una comuna, consultamos por ella, manteniendo los demás
    // parámetros (tipo de dato, vista, filtros) iguales
    const onClickGeoJson = useCallback(
        ({ object }: PickingInfo) => {
            if (object) {
                const newComuna = object.properties.COMUNA;
                if (placeName === newComuna) return;
                handleSubmit({
                    placeName: newComuna,
                    dataType: dataType === 'h3_conurbacion' ? 'h3_comuna' : dataType,
                    view: view,
                    table: table,
                    filter: filters.map(filterToString),
                });
            }
        },
        [placeName, dataType, view, table, filters],
    );

    /**
     * Retorna los datos del tooltip para una manzana/entidad/celda.
     * @param id ID de la manzana/entidad/celda.
     * @returns Datos asociados; nulo si no existen datos para la ID.
     */
    function getTooltipData(id: string) {
        function getCountDensityPercentage(
            conteo: number | undefined,
            densidad: number | undefined,
            porcentaje: number | undefined | null,
        ) {
            return [
                {
                    label: 'Conteo',
                    value: numberToString(conteo, ` ${tableToAbbreviation[table]}`),
                },
                {
                    label: 'Densidad',
                    value: numberToString(
                        densidad,
                        ` ${tableToAbbreviation[table]}/km²`,
                    ),
                },
                {
                    label: 'Porcentaje del total',
                    value: numberToString(porcentaje, '%', 100),
                },
            ];
        }

        const record = dataRecordsById[id];
        if (!record) return null;
        return {
            title: `ID: ${record.MANZENT ?? record.hex_id}`,
            sections: [
                {
                    title: 'Total',
                    rows: [
                        {
                            label: 'Población',
                            value: numberToString(record.poblacion, ' hab.'),
                        },
                        {
                            label: 'Hogares',
                            value: numberToString(record.hogares),
                        },
                        {
                            label: 'Viviendas',
                            value: numberToString(record.viviendas),
                        },
                        {
                            label: 'Área',
                            value: numberToString(record.area, ' m²', 1_000_000),
                        },
                    ],
                },
                ...(isBivariate
                    ? [
                          {
                              title: 'Filtrado X',
                              rows: getCountDensityPercentage(
                                  record.X?.conteo,
                                  record.X?.densidad,
                                  record.X?.porcentaje,
                              ),
                          },
                          {
                              title: 'Filtrado Y',
                              rows: getCountDensityPercentage(
                                  record.Y?.conteo,
                                  record.Y?.densidad,
                                  record.Y?.porcentaje,
                              ),
                          },
                      ]
                    : [
                          {
                              title: 'Filtrado',
                              rows: getCountDensityPercentage(
                                  record.conteo,
                                  record.densidad,
                                  record.porcentaje,
                              ),
                          },
                      ]),
            ],
        };
    }

    // obtenemos el tooltip para una manzana/entidad/celda según su ID; si es
    // una comuna, simplemente mostramos su nombre
    const getTooltip = useCallback(
        ({ object }: PickingInfo) => {
            if (!object) return null;
            if (object.hex_id) {
                return getTooltipData(object.hex_id);
            } else if (object.properties.MANZENT) {
                return getTooltipData(object.properties.MANZENT);
            } else {
                return { title: String(object.properties.COMUNA), sections: [] };
            }
        },
        [dataRecordsById, isBivariate, table],
    );

    const onHover = useCallback(
        (info: PickingInfo, event: MjolnirPointerEvent) => {
            setHoveredFromLegend(false);
            setHoveredDataId(
                isBivariate
                    ? (info.object?.hex_id ?? info.object?.properties?.MANZENT)
                    : undefined,
            );
            const content = getTooltip(info);
            if (!content) {
                setTooltip(undefined);
                return;
            }
            setTooltip({
                ...content,
                x: event.srcEvent.clientX,
                y: event.srcEvent.clientY,
            });
        },
        [getTooltip, isBivariate],
    );

    const onBivariatePointHover = useCallback((id: string | undefined) => {
        setHoveredDataId(id);
        setHoveredFromLegend(id !== undefined);
        setTooltip(undefined);
    }, []);

    const getColor = useCallback(
        (d: DataRecord | undefined) => {
            if (!d) return NAN_COLOR;
            if (isBivariate) {
                const bivariateLegend = legend as BivariateBins;
                return getBivariateColor(
                    d.X?.[view] ?? null,
                    d.Y?.[view] ?? null,
                    bivariateLegend.X[view],
                    bivariateLegend.Y[view],
                    BIVARIATE_COLORS,
                    NAN_COLOR,
                );
            } else {
                const univariateLegend = legend as UnivariateMaxValues;
                return getUnivariateColor(
                    d[view] ?? null,
                    univariateLegend[view],
                    scale,
                    NAN_COLOR,
                );
            }
        },
        [legend, view, isBivariate],
    );

    // capa que contiene los datos a mostrar, pueden ser celdas de H3
    // (cargadas con H3HexagonLayer directamente desde `dataRecordsArray`) o
    // manzanas/entidades (se cargan las geometrías por separado)
    const dataLayer =
        !placeName || !dataAvailable
            ? new GeoJsonLayer({ id: 'empty-layer', data: [] })
            : dataType !== 'manzent'
              ? new H3HexagonLayer({
                    id: `h3-${placeName}`,
                    data: dataRecordsArray,
                    getHexagon: (d) => d.hex_id,
                    extruded: false,
                    stroked: true,
                    filled: true,
                    lineWidthMinPixels: 0,
                    opacity: 0.4,
                    getLineColor: (d) =>
                        d.hex_id === hoveredDataId ? [255, 255, 0] : [60, 60, 60],
                    getLineWidth: (d) => (d.hex_id === hoveredDataId ? 3 : 1),
                    getFillColor: (d) =>
                        d.hex_id === hoveredDataId ? [255, 255, 0] : getColor(d),
                    updateTriggers: {
                        getFillColor: [legend, view, hoveredDataId],
                        getLineColor: [hoveredDataId],
                        getLineWidth: [hoveredDataId],
                    },
                    pickable: true,
                })
              : new GeoJsonLayer({
                    id: `manzent-${placeName}`,
                    data: `/api/comuna/${placeName}/manzent-geom/`,
                    loaders: [FlatGeobufLoader],
                    // load centroids for each manzent (for bivariate legend
                    // hovering)
                    onDataLoad: <T,>(data: T) => {
                        if (placeNameRef.current !== placeName) return;
                        if (
                            !data ||
                            typeof data !== 'object' ||
                            !('features' in data) ||
                            !Array.isArray(data.features)
                        ) {
                            return;
                        }
                        setManzentPositions(
                            Object.fromEntries(
                                data.features.flatMap((feature) => {
                                    const id = feature.properties?.MANZENT;
                                    if (id === undefined || id === null) return [];
                                    const [longitude, latitude] =
                                        centroid(feature).geometry.coordinates;
                                    return [
                                        [
                                            String(id),
                                            [longitude, latitude] as [number, number],
                                        ] as const,
                                    ];
                                }),
                            ),
                        );
                    },
                    stroked: true,
                    filled: true,
                    lineWidthMinPixels: 0,
                    opacity: 0.4,
                    getLineColor: (d) =>
                        d.properties.MANZENT === hoveredDataId
                            ? [255, 255, 0]
                            : [60, 60, 60],
                    getLineWidth: (d) =>
                        d.properties.MANZENT === hoveredDataId ? 3 : 1,
                    getFillColor: (d): [number, number, number] => {
                        const id = d.properties.MANZENT;
                        return id === hoveredDataId
                            ? [255, 255, 0]
                            : getColor(dataRecordsById[id]);
                    },
                    updateTriggers: {
                        getFillColor: [legend, view, hoveredDataId],
                        getLineColor: [hoveredDataId],
                        getLineWidth: [hoveredDataId],
                    },
                    pickable: true,
                });

    // capas a mostrar (comunas para clickear + capa de datos)
    const layers = [
        new MVTLayer({
            id: 'comunas',
            data: '/api/tiles/{z}/{x}/{y}/',
            stroked: true,
            filled: true,
            lineWidthMinPixels: 2,
            getLineColor: [60, 60, 60],
            getLineWidth: 1,
            getFillColor: (d) => [
                60,
                60,
                60,
                !placeName ||
                usedComunas.every((comuna) => d.properties.COMUNA !== comuna)
                    ? 0.4 * 255
                    : 0,
            ],
            maxZoom: 12,
            updateTriggers: {
                getFillColor: [placeName],
            },
            pickable: true,
            onClick: onClickGeoJson,
            autoHighlight: true,
        }),
        dataLayer,
    ];

    const hoveredPosition = useMemo(() => {
        if (!hoveredDataId) return undefined;
        if (dataType === 'manzent') return manzentPositions[hoveredDataId];
        const [latitude, longitude] = cellToLatLng(hoveredDataId);
        return [longitude, latitude] as [number, number];
    }, [dataType, hoveredDataId, manzentPositions]);

    return (
        <div className="flex w-full h-full">
            <aside className="flex h-full min-h-0 w-80 min-w-80 shrink-0 flex-col overflow-y-auto border-r border-slate-200 bg-white p-5 shadow-sm">
                <Form
                    placesByRegion={
                        selectedDataType === 'h3_conurbacion'
                            ? conurbacionesByRegion
                            : comunasByRegion
                    }
                    variablesList={variablesList[selectedTable]}
                    maxFilters={MAX_FILTERS}
                    selectedRegion={selectedRegion}
                    selectedPlace={selectedPlace}
                    selectedDataType={selectedDataType}
                    selectedView={selectedView}
                    selectedTable={selectedTable}
                    selectedFilters={selectedFilters}
                    onRegionChange={setSelectedRegion}
                    onPlaceChange={setSelectedPlace}
                    onDataTypeChange={(newType) =>
                        setSelectedDataType(isDataType(newType) ? newType : 'manzent')
                    }
                    onViewChange={(newView) =>
                        setSelectedView(isView(newView) ? newView : 'conteo')
                    }
                    onTableChange={(newTable) =>
                        setSelectedTable(isTable(newTable) ? newTable : 'personas')
                    }
                    onFilterChange={(index, field, value) => {
                        if (field !== 'catY' && !value) return;
                        setSelectedFilters((filters) =>
                            filters.map((filter, filterIndex) => {
                                if (filterIndex !== index) return filter;
                                if (field === 'variable') {
                                    return { variable: value as string, catX: '' };
                                }
                                return { ...filter, [field]: value };
                            }),
                        );
                    }}
                    onSubmit={handleFormSubmit}
                />
            </aside>
            <MapView
                viewport={viewport}
                layers={layers}
                legend={legend}
                bivariateData={dataRecordsArray}
                view={view}
                table={table}
                scale={scale}
                tooltip={tooltip}
                hoveredId={hoveredDataId}
                hoveredPosition={hoveredPosition}
                hoveredTooltipFromLegend={
                    hoveredFromLegend && hoveredDataId
                        ? (getTooltipData(hoveredDataId) ?? undefined)
                        : undefined
                }
                onViewStateChange={setViewport}
                onHover={onHover}
                onBivariatePointHover={onBivariatePointHover}
            />
        </div>
    );
}
