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
#
# build-essential saiu daqui. Todas as dependencias, inclusive as do OCR,
# tem wheel pronta para linux — nada compila. O compilador eram uns 400 MB
# instalados em toda imagem e em todo build, ocupando disco na VPS sem nunca
# ser usado. O --only-binary abaixo garante que isso continue verdade: se um
# dia faltar uma wheel, o pip recusa e diz qual, em vez de tentar compilar
# sem ter compilador.
RUN apt-get update && apt-get install -y --no-install-recommends \
        curl libgomp1 libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# A rede desta VPS derruba download grande. Ja aconteceu com o opencv (79 MB,
# quebrou aos 33) e com o scipy (37,7 MB, quebrou aos 21,5).
#
# O --retries do pip NAO cobre esse caso, e isso nao e obvio: ele configura a
# repeticao da urllib3 para falha AO ABRIR a conexao. Aqui a conexao abre bem e
# morre no meio do corpo da resposta; a urllib3 levanta ProtocolError de dentro
# do stream, e nenhuma camada de repeticao chega a ver. O rastro do erro mostra
# isso: response.raw.stream() -> _error_catcher -> ProtocolError.
#
# A repeticao que resolve e a do comando inteiro, no laco abaixo. E por isso o
# --no-cache-dir saiu daqui: sem cache, cada tentativa rebaixaria do zero tudo
# que ja tinha dado certo. O cache e apagado no fim da propria camada, entao
# nao chega a pesar na imagem.
# O --timeout continua util para a outra falha possivel, a conexao lenta.
ARG PIP_OPTS="--retries 10 --timeout 180 --only-binary=:all:"

# Estado da maquina de build, antes de instalar qualquer coisa.
#
# O pip nao diz o nome do que o derrubou. Quando a falha nao e de
# empacotamento ele sai com codigo 2, que no codigo-fonte dele e literalmente
# `except BaseException: return UNKNOWN_ERROR` — disco cheio, erro de sistema
# de arquivos e socket morrendo fora do tratamento de rede caem todos ali,
# com a mesma mensagem inutil. O diagnostico vai dentro do RUN do proprio
# pip, e nao numa camada propria, porque numa camada propria o Docker o
# cacharia: na tentativa seguinte ele apareceria como CACHED sem imprimir
# nada, justamente quando se precisa dele.
#
# Ja se pagou: foi ele que mostrou 142 GB livres e 6 GB de memoria
# disponiveis numa falha que todo mundo teria atribuido a disco.
COPY requirements.txt .
RUN echo "=== maquina de build ===" ; df -h / ; head -3 /proc/meminfo ; uname -m ; \
    for n in 1 2 3 4 5; do \
        echo ">>> pip, tentativa $n de 5" ; \
        pip install $PIP_OPTS -r requirements.txt && ok=sim && break ; \
        sleep 10 ; \
    done ; \
    rm -rf /root/.cache/pip ; \
    [ "$ok" = sim ]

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
# Mesmo laco do pip de cima: o opencv tem 79 MB e e exatamente o tipo de
# download que esta rede derruba. A diferenca e o fim — aqui a desistencia
# nao derruba o build, so avisa.
RUN for n in 1 2 3 4 5; do \
        echo ">>> pip OCR, tentativa $n de 5" ; \
        pip install $PIP_OPTS -r requirements-ocr.txt && ok=sim && break ; \
        sleep 10 ; \
    done ; \
    rm -rf /root/.cache/pip ; \
    [ "$ok" = sim ] \
    || echo ">>> [AVISO] OCR nao instalado apos 5 tentativas. O painel sobe normalmente; a conferencia geografica fica indisponivel ate um proximo build."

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
