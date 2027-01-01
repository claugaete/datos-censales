# Proyecto de datos censales

El siguiente repositorio consiste en una aplicación web que permite la
visualización de datos sintéticos a nivel subcomunal para los resultados del
Censo 2024 (generados con [el siguiente
repositorio](https://github.com/vgalfaro/synthetic-data)). Actualmente, se
puede visualizar cualquier cruce de dos variables a nivel de comuna (por
manzana o [celdas de H3](https://h3geo.org/) de resolución 10), o a nivel de
conurbación (celdas de H3 de resolución 9).

## Quickstart

A continuación se detallan los pasos a seguir para poder correr la aplicación
desde cero.

### Generación de datos

Para ejecutar los scripts de descarga y preprocesamiento de datos del backend,
se requiere instalar [`uv`](https://docs.astral.sh/uv/) y ejecutar, en el
directorio `backend`:
```
uv sync --group datagen

uv run scripts/<nombre del script>.py
```

Se deben ejecutar todos los scripts en orden para que la aplicación tenga los
datos necesarios para funcionar.

Si se desea, se pueden convertir los scripts a notebooks de Jupyter
ejecutando, en el directorio `backend`:
```
uv run jupytext --sync scripts/*.py
```

### Construcción de imágenes

Para construir las imágenes correspondientes al frontend y al backend,
ejecutar uno de los dos comandos siguientes, según si se desea construir la
versión de desarrollo o de producción:
```
# dev
docker compose -f docker-compose.dev.yml build

# prod
docker compose -f docker-compose.yml build
```

Para correr el contenedor:
```
# dev
docker compose -f docker-compose.dev.yml up

# prod
docker compose -f docker-compose.yml up
```

## Backend

El backend está construido con FastAPI; todos los métodos accesibles se
encuentran en el archivo principal ([`app.py`](backend/app.py)), y su
documentación se puede acceder fácilmente mediante la página autogenerada por
FastAPI en la URL `<URL del backend>/docs`.

Además, se tienen los siguientes scripts para la generación de los datos
necesarios para el funcionamiento de la aplicación:

- [`01_file_download`](backend/scripts/01_file_download.py): descarga de
   datos.
    - Cartografía del Censo 2024; se extrae información como los datos a nivel
      de manzana y límites urbanos.
    - Datos de OpenStreetMap para todo Chile; se extraen las áreas no
      residenciales de cada ciudad, para realizar *masking* durante el cambio
      de soporte a celdas H3.
    - [Open Buildings 2.5D Temporal
      Dataset](https://sites.research.google/gr/open-buildings/temporal/) de
      Google, para obtener las alturas de edificios a lo largo de Chile, y de
      esta forma realizar una asignación de población proporcional al volumen
      de edificios, no solamente a su área.
- [`02_get_geometries`](backend/scripts/02_get_geometries.py): generación de
   archivos auxiliares y de geometrías.
    - JSONs que asocian distintas variables (cada comuna con su CUT, cada
      comuna con su región, cada comuna con us bounding box, etcétera). Estos
      son utilizados posteriormente por la aplicación.
    - Un archivo MBTiles que incluye a todas las comunas de Chile (para poder
      clickear en la comuna que se desea visualizar).
    - Generación de un archivo FlatGeoBuf por comuna, con sus
      manzanas/entidades. Se simplifican las geometrías para que el archivo
      sea más liviano, y se utiliza el formato FlatGeoBuf ya que, al ser
      binario, se puede transmitir de manera eficiente entre el backend y el
      frontend.
- [`03_manzent_masking`](backend/scripts/03_manzent_masking.py): *masking* de
  manzanas, usando los datos de OpenStreetMap para descartar el área utilizada
  por zonas no residenciales a la hora de interpolar los datos por manzana a
  celdas de H3.
- [`04_get_stats`](backend/scripts/04_get_stats.py): obtiene los datos finales
  a mostrar en la aplicación web.
    - Para cada manzana/celda, guarda la cantidad total de personas, viviendas
      y hogares en un CSV.
    - Para cada comuna/conurbación, guarda el conteo para cada manzana/celda,
      y para todos los pares posibles de variables a cruzar. Estos datos se
      guardan en archivos Parquet debido a la gran cantidad de filas.
    - Los datos a nivel de celda de H3 (tanto para comunas como para
      conurbaciones) se obtienen mediante *volume-weighted masked
      interpolation* de los datos a nivel de manzanas. *Volume-weighted* se
      refiere a que la población es repartida de manera proporcional al
      volumen utilizado por los edificios de cada manzana (usando el Open
      Buildings 2.5D Temporal Dataset para obtener áreas y alturas), y
      *masked* se refiere a la exclusión de zonas no residenciales (ver script
      anterior).

## Frontend

El frontend fue construido utilizando React + Vite. Actualmente solo posee
contenido la página principal de la aplicación (archivo
[`index.tsx`](frontend/src/routes/index.tsx)). Se guardan dos componentes
aparte: el formulario utilizado para escoger qué visualización mostrar
([`Form.tsx`](frontend/src/components/Form.tsx)), y el objeto correspondiente
al mapa con la visualización completa, incluyendo la leyenda
([`MapView.tsx`](frontend/src/components/MapView.tsx)).

## Trabajo futuro

Las principales tareas pendientes son:

- Verificar el correcto funcionamiento de la visualización de cruces con una
  cantidad de variables distinta a 2. Esta es la adición más reciente, y tiene
  algunos aspectos que se podrían pulir. El más notorio ocurre cuando uno
  visualiza los datos de un lugar usando la vista "Porcentaje" y sin filtros.
  Como esta es la población completa de la comuna, todas las celdas/manzanas
  deberían indicar un 100% (ya que el 100% de la población de la comuna está
  considerada dentro del conteo filtrado). Sin embargo, debido a que la
  población total viene de datos del Censo y la población filtrada (aunque no
  tenga filtros) se obtiene sumando los perfiles con cruces de variables,
  estos números no siempre calzan, generando valores distintos a un 100%.
- Agregar información a las demás secciones de la aplicación (descargas de
  datos en la sección "Descargas", e información general en la sección "Acerca
  de").
- Realizar el deployment de la aplicación, para que así sea accesible sin
  necesidad de ejecutar todos los scripts de generación de datos ni construir
  las imágenes de Docker en un computador propio.