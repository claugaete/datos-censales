# %% [markdown]
# # Descarga de archivos de datos
#
# Este script realiza la descarga de los datos necesarios para la aplicación.

# %% [markdown]
# ## Imports y funciones

# %%
import json
import os
import zipfile
from collections.abc import Callable, Iterable
from multiprocessing.pool import ThreadPool
from pathlib import Path
from typing import Any

import geopandas as gpd
import pyproj
import requests
import s2geometry as s2
import shapely
from google.cloud import storage
from rasterio.transform import Affine
from shapely.geometry import Polygon
from shapely.ops import transform
from tqdm import tqdm

try:
    DATA_PATH = Path(__file__).resolve().parent.parent / "data"
except NameError:
    DATA_PATH = Path("..") / "data"

RAW_DATA_PATH = DATA_PATH / "raw"
INTERIM_DATA_PATH = DATA_PATH / "interim"


# %%
def unzip(zip_path: Path, out_dir: Path):
    """Extrae un ZIP desde `zip_path` a la carpeta `out_dir`."""
    with zipfile.ZipFile(zip_path, "r") as zip_ref:
        zip_ref.extractall(out_dir)


# %%
def download_file(url: str, download_path: Path, chunk_size: int = 8192, **kwargs):
    """
    Descarga un archivo, mostrando una barra de progreso y creando el
    directorio si es necesario.

    Parameters
    ---
    url : str
        URL desde la cual se desea descargar el archivo.
    download_path : Path
        Ruta en la cual se desea guardar el archivo.
    chunk_size : int, default: 8192
        Número de bytes que se leen a memoria en cada paso (para ir aumentando
        el progreso).
    **kwargs
        Argumentos que serán pasados a la barra de progreso, creada con
        `tqdm.tqdm`.
    """

    download_path.parent.resolve().mkdir(parents=True, exist_ok=True)

    response = requests.get(url, stream=True)
    try:
        response.raise_for_status()
    except requests.exceptions.HTTPError as e:
        print(f"Error descargando {url}: " + str(e))
        return
    file_size = response.headers.get("Content-Length")
    desc = f"Descargando {Path(download_path).name}"
    if file_size is None:
        progress_bar = tqdm(unit="B", unit_scale=True, desc=desc, **kwargs)
    else:
        progress_bar = tqdm(
            unit="B",
            unit_scale=True,
            total=int(file_size),
            desc=desc,
            **kwargs,
        )

    with open(download_path, mode="wb") as file:
        for chunk in response.iter_content(chunk_size=chunk_size):
            file.write(chunk)
            progress_bar.update(len(chunk))

    progress_bar.close()


# %% [markdown]
# ## Cartografía censal

# %%
download_file(
    "https://storage.googleapis.com/bktdescargascenso2024/Cartografia/GEOPARQUET/Cartografia_censo2024_Pais.zip",
    RAW_DATA_PATH / "Cartografia.zip",
)

# %%
unzip(RAW_DATA_PATH / "Cartografia.zip", INTERIM_DATA_PATH / "censo")

# %% [markdown]
# ## Datos de OpenStreetMap

# %%
download_file(
    "https://download.geofabrik.de/south-america/chile-latest.osm.pbf",
    RAW_DATA_PATH / "Chile.osm.pbf",
)

# %% [markdown]
# ## Dataset de edificios (con alturas)

# %%
# este código fue extraído y modificado a partir del código presente en
# https://colab.research.google.com/github/google-research/google-research/blob/master/building_detection/open_buildings_temporal_download_region_geotiffs.ipynb

_DOWNLOAD_YEAR = 2023
_GCS_BUCKET = "open-buildings-temporal-data"
_DATASET_VERSION = "v1"
_GCS_MANIFESTS_FOLDER = "manifests"
_MAX_NUM_THREADS = 8
_MANIFEST_S2_LEVEL = 2


def get_bounding_box_s2_covering_tokens(
    region_geometry: shapely.geometry.base.BaseGeometry,
) -> list[str]:
    """Returns the s2_tokens of the bounding box of the provided geometry."""
    region_bounds = region_geometry.bounds
    s2_lat_lng_rect = s2.S2LatLngRect.FromPointPair(
        s2.S2LatLng.FromDegrees(region_bounds[1], region_bounds[0]),
        s2.S2LatLng.FromDegrees(region_bounds[3], region_bounds[2]),
    )
    coverer = s2.S2RegionCoverer()
    # NOTE: Should be kept in-sync with manifest s2 cell level.
    coverer.set_fixed_level(_MANIFEST_S2_LEVEL)
    coverer.set_max_cells(1000000)
    return [cell.ToToken() for cell in coverer.GetCovering(s2_lat_lng_rect)]


def get_matching_manifest_blobs(
    s2_token: str, storage_client: storage.Client
) -> list[storage.Blob]:
    """Returns a list of manifest blobs for the given s2_token."""
    token_manifest_blobs = list(
        storage_client.list_blobs(
            _GCS_BUCKET,
            prefix=os.path.join(
                _DATASET_VERSION, _GCS_MANIFESTS_FOLDER, f"{s2_token}_"
            ),
        )
    )
    matching_manifest_blobs = [
        blob for blob in token_manifest_blobs if f"_{_DOWNLOAD_YEAR!s}_" in blob.name
    ]
    return matching_manifest_blobs


def multithreaded_fn(progress_bar_desc: str, fn: Callable, items: Iterable[Any]):
    """Run `fn` on `items` using multithreading and display a progress bar."""
    fn_results = []
    with (
        tqdm(total=len(items), desc=progress_bar_desc) as pbar,
        ThreadPool(processes=_MAX_NUM_THREADS) as pool,
    ):
        for result in pool.map(fn, items):
            fn_results.extend(result)
            pbar.update(1)
    return fn_results


def multithreaded_get_matching_manifest_blobs(
    s2_tokens: list[str], storage_client: storage.Client
) -> list[storage.Blob]:
    """Returns a list of manifest blobs for the given s2_tokens."""
    return multithreaded_fn(
        "Fetching matching manifests",
        lambda token: get_matching_manifest_blobs(token, storage_client),
        s2_tokens,
    )


def extract_tile_polygons(
    manifest_bytes: bytes,
) -> list[str]:
    """Extracts GeoTIFF urls from a manifest."""
    tile_polys = []
    manifest = json.loads(manifest_bytes)
    crs = None
    for tileset in manifest["tilesets"]:
        for source in tileset["sources"]:
            # All tiles in a manifest should have the same projection
            if crs is None:
                crs = tileset["crs"]
            affine_transform = source["affineTransform"]
            transform = Affine.translation(
                affine_transform["translateX"], affine_transform["translateY"]
            ) * Affine.scale(affine_transform["scaleX"], affine_transform["scaleY"])
            dimensions = source["dimensions"]
            width = dimensions["width"]
            height = dimensions["height"]

            corners = [(0, 0), (width, 0), (width, height), (0, height)]
            corners = [transform * corner for corner in corners]

            uri = source["uris"][0]
            object_path = manifest["uriPrefix"] + uri
            tile_polys.append((object_path, Polygon(corners)))

    return tile_polys, crs


def extract_geotiff_urls(
    manifest_blob: storage.Blob,
    region_geometry: shapely.geometry.base.BaseGeometry,
) -> list[str]:
    """Extracts GeoTIFF urls from a manifest intersecting `region_geometry`."""
    manifest_bytes = manifest_blob.download_as_bytes()
    tile_polys, crs = extract_tile_polygons(manifest_bytes)
    # EPSG:4326 is the standard WGS84 lat/lon coordinate system. We transform
    # region_geometry from EPSG:4326 to manifest's projection before doing
    # intersection check.
    transformer = pyproj.Transformer.from_crs("epsg:4326", crs, always_xy=True)
    region_geometry = transform(transformer.transform, region_geometry)
    geotiff_urls = []
    for url, poly in tile_polys:
        if poly.intersects(region_geometry):
            geotiff_urls.append(url)

    return geotiff_urls


def multithreaded_extract_geotiff_urls(
    manifest_blobs: list[storage.Blob],
    region_geometry: shapely.geometry.base.BaseGeometry,
) -> list[str]:
    """Extracts GeoTIFF urls from manifests."""
    return multithreaded_fn(
        "Extracting urls",
        lambda manifest_blob: extract_geotiff_urls(manifest_blob, region_geometry),
        manifest_blobs,
    )


# %%
lu = gpd.read_parquet(
    INTERIM_DATA_PATH / "censo" / "Cartografia_censo2024_Pais_Limite_Urbano.parquet"
)
geometry = lu.union_all()

# %%
print("Procesando GeoTIFFs...")
storage_client = storage.Client.create_anonymous_client()
s2_tokens = get_bounding_box_s2_covering_tokens(geometry)

region_manifest_blobs = multithreaded_get_matching_manifest_blobs(
    s2_tokens, storage_client
)

geotiff_urls = multithreaded_extract_geotiff_urls(region_manifest_blobs, geometry)

# %%
print("Descargando GeoTIFFs...")
(RAW_DATA_PATH / "buildings").mkdir(exist_ok=True)
for url in tqdm(geotiff_urls):
    bucket = storage_client.bucket("open-buildings-temporal-data")
    blob = bucket.blob(url.removeprefix("gs://open-buildings-temporal-data/"))
    blob.download_to_filename(RAW_DATA_PATH / "buildings" / url.split("/")[-1])
