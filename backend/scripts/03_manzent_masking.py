# %% [markdown]
# # *Masking* de manzanas
#
# En este script, realizaremos *masking* de las manzanas para solamente incluir
# el área que no sean edificios cuyo uso no esté declarado como no residencial.
# Esto entregará resultados más precisos a la hora de realizar cambio de soporte
# a celdas H3. Actualmente, solo estamos realizando *masking* para las manzanas,
# ya que no estamos considerando áreas rurales en las visualizaciones con celdas
# H3.
#
# **A considerar**: en los casos donde una manzana no posee área valida,
# actualmente la población presente en esa manzana es descartada. Esto implica
# que la población total a nivel de manzana no necesariamente va a calzar con la
# población total a nivel de celda H3. Si se desea solucionar este problema, se
# podría declarar que en manzanas que no poseen área válida, se mantenga el área
# original de la manzana en vez de dejar el área vacía. Luego, la población
# presente en esa manzana se repartirá uniformemente en vez de ser descartada.

# %%
from pathlib import Path

import geopandas as gpd
import quackosm as qosm
from shapely import unary_union
from tqdm import tqdm

try:
    DATA_PATH = Path(__file__).resolve().parent.parent / "data"
except NameError:
    DATA_PATH = Path("..") / "data"

CENSO_DATA_PATH = DATA_PATH / "interim" / "censo"
MASKS_DATA_PATH = DATA_PATH / "interim" / "masking"

MASKS_DATA_PATH.mkdir(exist_ok=True)

# %%
manzanas = (
    gpd.read_parquet(CENSO_DATA_PATH / "Cartografia_censo2024_Pais_Manzanas.parquet")
    .rename_geometry("geometry")
    .set_index("MANZENT")
    .to_crs(4326)[["COMUNA", "geometry"]]
)

# %%
# cargamos todos los edificios y áreas de Chile que no sean residenciales
# (no son tantas, ~100k, por lo que es mejor mantenerlas en memoria siempre)
pois_gdf = qosm.convert_pbf_to_geodataframe(
    DATA_PATH / "raw" / "Chile.osm.pbf",
    tags_filter={
        "amenity": True,
        "shop": True,
        "tourism": True,
        "leisure": True,
        "office": True,
        "building": ["commercial", "industrial", "office"],
    },
    working_directory=DATA_PATH / "interim" / "quackosm",
    keep_all_tags=False,
    explode_tags=False,
    verbosity_mode="silent",
).to_crs(4326)
pois_gdf = pois_gdf[pois_gdf.geom_type.isin(["Polygon", "MultiPolygon"])]

# %%
with tqdm(manzanas.groupby("COMUNA")) as iter:
    for comuna, manzanas_comuna in iter:
        iter.set_description(comuna)

        minx, miny, maxx, maxy = manzanas_comuna.total_bounds

        pois_comuna_gdf = pois_gdf.cx[minx:maxx, miny:maxy]

        manzanas_clipped = manzanas_comuna[["geometry"]].reset_index()
        if len(pois_comuna_gdf) > 0:
            manzanas_clipped = manzanas_clipped.overlay(
                pois_comuna_gdf[["geometry"]],
                how="difference",
                keep_geom_type=True,
            )
        manzanas_clipped = gpd.GeoDataFrame(
            manzanas_clipped.groupby("MANZENT").geometry.agg(
                lambda polys: unary_union(polys, grid_size=1e-6)
            ),
            crs=4326,
        )

        manzanas_clipped.to_parquet(MASKS_DATA_PATH / f"{comuna}.parquet")
