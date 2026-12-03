FROM python:3.10-slim

# O numpy/OpenBLAS abre 16 threads por thread que o chama. Com o pool de download
# do scan isso estourou a memoria do processo em producao; travar em 1 resolve.
ENV OPENBLAS_NUM_THREADS=1 \
    OMP_NUM_THREADS=1 \
    MKL_NUM_THREADS=1 \
    NUMEXPR_NUM_THREADS=1 \
    VECLIB_MAXIMUM_THREADS=1 \
    PYTHONUNBUFFERED=1

# libgomp1 e libgl1/libglib2.0-0 nao vem na imagem slim e sao exigidas pelo
# onnxruntime e pelo opencv que o rapidocr carrega. Sem elas o pacote instala
# mas o import falha em runtime, e a conferencia geografica aparece como
# indisponivel sem dizer por que.
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential curl libgomp1 libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# --retries e --timeout: o padrao do pip desiste rapido demais. O opencv, que
# vem junto do OCR, e um arquivo de 79 MB e ja quebrou no meio do download
# ("Broken pipe" aos 33 MB) num build do EasyPanel. Nao era erro do pacote, era
# a rede — mas o build inteiro ia junto.
ARG PIP_OPTS="--no-cache-dir --retries 10 --timeout 180"

COPY requirements.txt .
RUN pip install $PIP_OPTS -r requirements.txt

# O OCR em camada separada, e por ultimo: e a parte pesada e a que mais falha.
# Assim um novo build reaproveita tudo acima do cache e refaz so esta etapa.
#
# E NAO derruba o build. Sao 250 MB cujo download ja caiu duas vezes na rede do
# EasyPanel, e eles servem a uma funcao opcional: a conferencia geografica. Sem
# o OCR o painel inteiro funciona — so o botao "Conferir coordenadas" fica
# indisponivel. Trocar o sistema no ar por uma dependencia opcional seria a
# escolha errada.
#
# Nao e falha silenciosa: /api/health devolve "ocr": false com o motivo do
# import, e o log do build imprime o aviso abaixo. Para instalar depois, basta
# um novo build — a camada sera refeita.
COPY requirements-ocr.txt .
RUN pip install $PIP_OPTS -r requirements-ocr.txt \
    || echo ">>> [AVISO] OCR nao instalado. O painel sobe normalmente; a \
conferencia geografica fica indisponivel ate um proximo build."

COPY . .

# Diretorios de dados: ficam fora do git, entao precisam existir na imagem.
# Monte-os como volume na VPS para o historico sobreviver a um redeploy.
RUN mkdir -p extracted_images reports cache_extracao historico auditoria/documentos

EXPOSE 5000

# Um unico worker de proposito: o progresso do scan, o cache de pares e o
# historico em andamento vivem na memoria do processo. Com 2+ workers cada
# requisicao cairia num processo diferente e o painel perderia o estado.
# As threads cobrem as requisicoes simultaneas do painel.
#
# timeout alto porque a varredura de uma fase e o OCR rodam dentro do processo
# por dezenas de minutos: com o padrao de 30 s o arbiter mataria o worker no
# meio do trabalho e o scan seria perdido.
CMD ["gunicorn", "--workers", "1", "--threads", "8", "--timeout", "1800", \
     "--graceful-timeout", "60", "--access-logfile", "-", \
     "--bind", "0.0.0.0:5000", "app:app"]
