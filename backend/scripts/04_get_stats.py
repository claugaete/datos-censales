# %% [markdown]
# # Obtención de estadísticas
#
# En este script, utilizamos los datos a nivel de manzana para generar las
# distintas estadísticas que se visualizarán en la aplicación (con distintas
# resoluciones) y se disponibilizarán para su descarga.

# %%
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import rasterio
from rasterio.mask import mask
from scipy import sparse
from shapely.geometry import box
from tobler.util import h3fy
from tqdm.auto import tqdm

try:
    DATA_PATH = Path(__file__).resolve().parent.parent / "data"
except NameError:
    DATA_PATH = Path("..") / "data"

TABLES = ("personas", "hogares", "viviendas")

BUILDINGS_DATA_PATH = DATA_PATH / "raw" / "buildings"
CENSO_DATA_PATH = DATA_PATH / "interim" / "censo"
MASKS_DATA_PATH = DATA_PATH / "interim" / "masking"
STATS_DATA_PATH = DATA_PATH / "processed" / "stats"

(STATS_DATA_PATH / "cruces_h3").mkdir(parents=True, exist_ok=True)
(STATS_DATA_PATH / "cruces_conurbacion").mkdir(parents=True, exist_ok=True)
for table in TABLES:
    (STATS_DATA_PATH / "cruces_h3" / table).mkdir(exist_ok=True)
    (STATS_DATA_PATH / "cruces_conurbacion" / table).mkdir(exist_ok=True)

# %%
manzanas = (
    gpd.read_parquet(CENSO_DATA_PATH / "Cartografia_censo2024_Pais_Manzanas.parquet")
    .rename_geometry("geometry")
    .set_index("MANZENT")
)
entidades = (
    gpd.read_parquet(CENSO_DATA_PATH / "Cartografia_censo2024_Pais_Entidades.parquet")
    .rename_geometry("geometry")
    .set_index("MANZENT")
)

# %%
manzent = pd.concat([manzanas, entidades])

# %%
limites_urbanos = gpd.read_parquet(
    CENSO_DATA_PATH / "Cartografia_censo2024_Pais_Limite_Urbano.parquet"
)


# %% [markdown]
# ## Funciones de cambio de soporte

# %%
tif_gdfs = []
for tif_path in BUILDINGS_DATA_PATH.glob("*.tif"):
    with rasterio.open(tif_path) as src:
        partial_tif_gdf = gpd.GeoDataFrame(
            {"tif_name": [tif_path.name], "geometry": [box(*src.bounds)]},
            crs=src.crs,
        )
        tif_gdfs.append(partial_tif_gdf.to_crs(4326))

tif_gdf = gpd.GeoDataFrame(pd.concat(tif_gdfs))


# %%
def height_aware_area_binning(
    source_gdf: gpd.GeoDataFrame, target_gdf: gpd.GeoDataFrame
) -> sparse.csr_array:

    overlayed = (
        source_gdf.reset_index()
        .dropna(subset="geometry")
        .overlay(target_gdf.reset_index())
        .to_crs(4326)
        .overlay(tif_gdf)
    )[lambda gdf: gdf.geom_type.isin(["Polygon", "MultiPolygon"])]

    pbar = tqdm(total=len(overlayed), leave=False)

    def process_tif_group(tif_name: str, rows: gpd.GeoDataFrame) -> pd.Series:
        with rasterio.open(BUILDINGS_DATA_PATH / tif_name) as src:
            results = {}
            rows = rows.to_crs(src.crs)
            for idx, row in rows.iterrows():
                # no se por qué, pero a veces la geometría no intersecta con
                # el raster aunque sí intersecta con la bounding box
                if not row["geometry"].intersects(box(*src.bounds)):
                    continue
                clipped, _ = mask(src, [row["geometry"]], crop=True)
                height_band = clipped[1]
                mask_band = clipped[2]
                valid = mask_band > 0.5
                results[idx] = np.sum(height_band[valid])
                pbar.update()
        return results

    weights = {}
    for tif_name, group in overlayed.groupby("tif_name"):
        weights.update(process_tif_group(tif_name, group))
    overlayed["weight"] = pd.Series(weights)

    pbar.n = pbar.total
    pbar.refresh()
    pbar.close()

    weights = sparse.csr_array(
        overlayed.groupby(["MANZENT", "hex_id"])["weight"]
        .sum()
        .reset_index()
        .pivot(columns="hex_id", index="MANZENT", values="weight")
        .reindex(index=source_gdf.index, columns=target_gdf.index)
        .fillna(0)
    )

    # normalizamos pesos (cada manzana se divide por su área total)
    totals = np.repeat(weights.sum(axis=1), np.diff(weights.indptr))
    np.divide(weights.data, totals, out=weights.data, where=totals != 0)

    return weights


# %% [markdown]
# ## Generación de estadísticas a nivel de manzana

# %% [markdown]
# A nivel de manzana, tendremos dos fuentes de información para las estadísticas:
#
# 1. Los cruces realizados por Vicente, que se deben encontrar en el directorio
#    `data/processed/stats/cruces` (con tres subdirectorios, `personas`,
#    `hogares` y `viviendas`, con los cruces correspondientes a cada tabla). De
#    aquí se extraerán los conteos filtrados según las variables solicitadas en
#    la aplicación.
# 2. Información del área y población total de cada manzana/entidad, que se
#    extraerá directamente de la cartografía del Censo. Al ser poca información,
#    se guardará toda en un único CSV que se mantendrá siempre cargado en el
#    backend de la aplicación web.


# %%
# función que recibe el GDF de una comuna y retorna sus estadísticas (número
# de habitantes y área)
def generate_stats(comuna_gdf: gpd.GeoDataFrame) -> pd.DataFrame:
    return pd.DataFrame(
        data={
            "poblacion": comuna_gdf.n_per,
            "hogares": comuna_gdf.n_hog,
            "viviendas": comuna_gdf.n_vp,
            "area": comuna_gdf.to_crs(5361).area / 1_000_000,
        },
        index=comuna_gdf.index,
    )


# %%
all_comunas: dict[str, gpd.GeoDataFrame] = {}
all_stats: dict[str, pd.DataFrame] = {}

for comuna, comuna_gdf in tqdm(manzent.groupby("COMUNA")):
    all_comunas[comuna] = comuna_gdf
    comuna_stats = generate_stats(comuna_gdf)
    all_stats[comuna] = comuna_stats.assign(COMUNA=comuna)

# %%
all_stats_df = pd.concat(all_stats.values())
all_stats_df.index = all_stats_df.index.astype(int)
all_stats_df.to_csv(STATS_DATA_PATH / "manzent.csv")

# %%
all_stats_df.sample(10)

# %% [markdown]
# ### Obtención de valores posibles para conteos

# %% [markdown]
# Creamos un JSON con las variables y categorías posibles para los conteos (así
# el frontend de la aplicación puede mostrarlas como opciones al usuario).

# %%
possible_values = {}

for tipo in ("personas", "hogares", "viviendas"):
    conteo_df = pd.read_parquet(
        # usamos la comuna con más filas para asegurar que estén todas las
        # categorías posibles
        STATS_DATA_PATH / "cruces" / tipo / "comuna=13201.parquet",
        engine="pyarrow",
    )

    possible_values_tipo = {}
    for col in conteo_df.columns.drop(["comuna", "manzana", "conteo"]):
        possible_values_tipo[col] = list(conteo_df[col].unique())
    possible_values[tipo] = possible_values_tipo

# %%
pd.Series(possible_values).to_json(STATS_DATA_PATH / "variables.json")

# %% [markdown]
# ## Generación de estadísticas a nivel de celda H3

# %%
H3_RESOLUTION_COMUNA = 10

# %% [markdown]
# Para cada comuna, realizamos cambio de soporte a celdas H3 (solamente
# considerando áreas urbanas, para disminuir la cantidad de celdas). Se utilizan
# las manzanas con *masking* para solamente considerar el área cubierta por
# edificios en cada manzana.

# %% [markdown]
# ### Cruces por celda

# %%
comunas_cuts = limites_urbanos[["COMUNA", "CUT"]].drop_duplicates().values

# %%
all_stats_h3: dict[str, pd.DataFrame] = {}

with tqdm(comunas_cuts) as pbar:
    for comuna, cut in pbar:
        pbar.set_description(comuna)

        comuna_stats_df = manzanas.loc[
            manzanas["CUT"] == cut, ["n_per", "n_hog", "n_vp"]
        ].rename(
            columns={"n_per": "poblacion", "n_hog": "hogares", "n_vp": "viviendas"}
        )
        valid_manzents = comuna_stats_df.index

        # obtenemos matriz de pesos (n_manzent filas x n_h3 columnas)
        manzent_geoms = (
            gpd.read_parquet(MASKS_DATA_PATH / f"{comuna}.parquet")
            .to_crs(5361)
            .reindex(valid_manzents)
        )
        h3_geoms: gpd.GeoDataFrame = h3fy(
            limites_urbanos[limites_urbanos["CUT"] == cut],
            resolution=H3_RESOLUTION_COMUNA,
        ).to_crs(5361)
        weights: sparse.csr_array = height_aware_area_binning(manzent_geoms, h3_geoms)

        # obtenemos datos generales de la comuna
        h3_stats_df = pd.DataFrame(
            weights.T @ comuna_stats_df.values,
            index=h3_geoms.index,
            columns=comuna_stats_df.columns,
        ).assign(area=h3_geoms.area / 1_000_000, COMUNA=comuna)
        all_stats_h3[comuna] = h3_stats_df

        # obtenemos datos para cada tabla
        for table in TABLES:
            # obtenemos datos a nivel de manzent
            try:
                # filtramos solo manzanas válidas
                conteo_df = pd.read_parquet(
                    STATS_DATA_PATH / "cruces" / table / f"comuna={cut}.parquet",
                )[
                    lambda df, valid_manzents=valid_manzents: df["manzana"].isin(
                        valid_manzents
                    )
                ]
            except FileNotFoundError:
                continue

            # obtenemos los perfiles existentes (profile_labels), junto con
            # asociar a cada fila con su perfil (profile_codes)
            profile_cols = conteo_df.columns.drop(
                ["comuna", "manzana", "conteo"]
            ).to_list()
            profile_groups = conteo_df.groupby(profile_cols, sort=True, observed=True)
            profile_codes = profile_groups.ngroup().to_numpy()
            profile_labels = profile_groups.size().index

            # hacemos lo mismo para manzanas, asociando cada fila con un
            # categórico correspondiente a la manzana
            manzent_codes = (
                conteo_df["manzana"]
                .astype(pd.CategoricalDtype(valid_manzents.astype(int)))
                .cat.codes
            )

            # convertimos la tabla en formato long a una tabla en formato wide
            # (sparse ya que hay muchos ceros, y si no es sparse utiliza
            # demasiado espacio) (n_profiles filas x n_manzent columnas)
            conteo_pivot = sparse.coo_matrix(
                (conteo_df["conteo"].to_numpy(), (profile_codes, manzent_codes)),
                shape=(len(profile_labels), len(valid_manzents)),
            ).tocsr()

            # multiplicamos para obtener datos a nivel de celda
            # (n_profiles filas x n_h3 columnas)
            counts = conteo_pivot @ weights

            # volvemos a la forma original del dataframe (long) y guardamos
            rows, cols, vals = sparse.find(counts)
            df_melted_no_vars = pd.DataFrame(
                {
                    "hex_id": pd.Categorical.from_codes(
                        cols, categories=h3_geoms.index
                    ),
                    "conteo": vals,
                }
            )
            df_melted = df_melted_no_vars.join(
                profile_labels[rows].to_frame(index=False)
            )[["hex_id"] + profile_cols + ["conteo"]]
            df_melted.to_parquet(
                STATS_DATA_PATH / "cruces_h3" / table / f"cruces_{cut}.parquet"
            )

# %%
all_stats_h3_df = pd.concat(all_stats_h3.values())
all_stats_h3_df.to_csv(STATS_DATA_PATH / "h3_comuna.csv")

# %%
all_stats_h3_df.sample(10)

# %% [markdown]
# ## Generación de estadísticas para conurbaciones

# %%
H3_RESOLUTION_CONURBACION = 9

# %% [markdown]
# ### Área y población por celda (+ guardado de matrices de pesos)

# %%
all_stats_conurbacion: dict[str, pd.DataFrame] = {}
conurbacion_weights: dict[tuple[str, str], sparse.csr_array] = {}
conurbacion_manzents: dict[tuple[str, str], list[int]] = {}
conurbacion_hex_ids: dict[tuple[str, str], list[str]] = {}

for conurbacion, group in tqdm(limites_urbanos.groupby("CONURBACION")):
    h3_geoms: gpd.GeoDataFrame = h3fy(
        group,
        resolution=H3_RESOLUTION_CONURBACION,
    ).to_crs(5361)

    stats_sum = pd.DataFrame(
        {
            "poblacion": 0,
            "hogares": 0,
            "viviendas": 0,
            "area": h3_geoms.area / 1_000_000,
            "CONURBACION": conurbacion,
        },
        index=h3_geoms.index,
    )

    for comuna in tqdm(group["COMUNA"].values, leave=False, desc=conurbacion):
        # obtenemos matriz de pesos (n_manzent filas x n_h3 columnas)
        manzana_geoms = gpd.read_parquet(MASKS_DATA_PATH / f"{comuna}.parquet").to_crs(
            5361
        )
        weights: sparse.csr_array = height_aware_area_binning(manzana_geoms, h3_geoms)

        # obtenemos datos a nivel de manzana
        stats_df = (
            manzanas.loc[manzanas["COMUNA"] == comuna, ["n_per", "n_hog", "n_vp"]]
            .rename(
                columns={"n_per": "poblacion", "n_hog": "hogares", "n_vp": "viviendas"}
            )
            .reindex(manzana_geoms.index)
            .fillna(0)
        )

        # generamos datos a nivel de celda H3
        h3_stats_df = pd.DataFrame(
            weights.T @ stats_df.values,
            index=h3_geoms.index,
            columns=stats_df.columns,
        ).assign(area=h3_geoms.area / 1_000_000, COMUNA=comuna)
        stats_sum[["poblacion", "hogares", "viviendas"]] += h3_stats_df[
            ["poblacion", "hogares", "viviendas"]
        ]

        # guardamos info (para los cruces de las demás tablas)
        conurbacion_weights[(conurbacion, comuna)] = weights
        conurbacion_manzents[(conurbacion, comuna)] = manzana_geoms.index
        conurbacion_hex_ids[(conurbacion, comuna)] = h3_geoms.index

    all_stats_conurbacion[conurbacion] = stats_sum

# %%
all_stats_conurbacion_df = pd.concat(all_stats_conurbacion.values())
all_stats_conurbacion_df.to_csv(STATS_DATA_PATH / "h3_conurbacion.csv")

# %%
all_stats_conurbacion_df.sample(10)

# %% [markdown]
# ### Cruces por celda

# %%
for table in TABLES:
    for conurbacion, group in tqdm(limites_urbanos.groupby("CONURBACION"), desc=table):
        profile_cols = None
        all_profiles_per_comuna = []

        # primera pasada: obtenemos todos los perfiles posibles en la
        # conurbación
        for comuna, cut in group[["COMUNA", "CUT"]].values:
            try:
                conteo_df: pd.DataFrame = pd.read_parquet(
                    STATS_DATA_PATH / "cruces" / table / f"comuna={cut}.parquet",
                )[
                    lambda df, valid_manzents=conurbacion_manzents[(conurbacion, comuna)]: (
                        df["manzana"].isin(valid_manzents)
                    )
                ]
            except FileNotFoundError:
                continue

            if profile_cols is None:
                profile_cols = conteo_df.columns.drop(
                    ["comuna", "manzana", "conteo"]
                ).to_list()

            all_profiles_per_comuna.append(conteo_df[profile_cols])

        all_profiles = (
            pd.concat(all_profiles_per_comuna, ignore_index=True)
            .drop_duplicates()
            .reset_index(drop=True)
        )
        profile_labels = pd.MultiIndex.from_frame(all_profiles)

        conteos_sum = None

        # segunda pasada: calculamos la matriz con los conteos para cada
        # comuna y sumamos para obtener el total
        for comuna, cut in tqdm(
            group[["COMUNA", "CUT"]].values, leave=False, desc=conurbacion
        ):
            # obtenemos datos a nivel de manzent
            try:
                conteo_df: pd.DataFrame = pd.read_parquet(
                    STATS_DATA_PATH / "cruces" / table / f"comuna={cut}.parquet",
                )[
                    lambda df, valid_manzents=conurbacion_manzents[(conurbacion, comuna)]: (
                        df["manzana"].isin(valid_manzents)
                    )
                ]
            except FileNotFoundError:
                continue

            # obtenemos los códigos (asociando cada fila de la tabla con el label correspondiente de su perfil y manzent)
            profile_codes = profile_labels.get_indexer(
                pd.MultiIndex.from_frame(conteo_df[profile_cols])
            )
            manzent_codes = (
                conteo_df["manzana"]
                .astype(
                    pd.CategoricalDtype(
                        conurbacion_manzents[(conurbacion, comuna)].astype(int)
                    )
                )
                .cat.codes
            )

            # convertimos la tabla en formato long a una tabla en formato wide
            # (sparse ya que hay muchos ceros, y si no es sparse utiliza
            # demasiado espacio) (n_profiles filas x n_manzent columnas)
            conteo_pivot = sparse.coo_matrix(
                (conteo_df["conteo"].to_numpy(), (profile_codes, manzent_codes)),
                shape=(
                    len(profile_labels),
                    len(conurbacion_manzents[(conurbacion, comuna)]),
                ),
            ).tocsr()

            # recuperamos pesos (n_manzent filas x n_h3 columnas)
            weights: sparse.csr_array = conurbacion_weights[(conurbacion, comuna)]

            # multiplicamos para obtener datos a nivel de celda
            # (n_profiles filas x n_h3 columnas)
            counts = conteo_pivot @ weights

            # sumamos resultados
            if conteos_sum is None:
                conteos_sum = counts
            else:
                conteos_sum = conteos_sum + counts
            del counts, conteo_df

        # volvemos a la forma original del dataframe (long) y guardamos
        rows, cols, vals = sparse.find(conteos_sum)
        df_melted_no_vars = pd.DataFrame(
            {
                "hex_id": pd.Categorical.from_codes(
                    cols, categories=conurbacion_hex_ids[(conurbacion, comuna)]
                ),
                "conteo": vals,
            }
        )
        conteos_melted = df_melted_no_vars.join(
            profile_labels[rows].to_frame(index=False)
        )[["hex_id"] + profile_cols + ["conteo"]]

        conteos_melted.to_parquet(
            STATS_DATA_PATH
            / "cruces_conurbacion"
            / table
            / f"cruces_{conurbacion}.parquet"
        )
