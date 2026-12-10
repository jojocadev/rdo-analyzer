"""
Visão por PAR DE ESCOLAS das duplicatas de uma execução.

O motor (analisar_fase.py) produz um grupo por IMAGEM compartilhada. Para auditar,
o que interessa é a relação entre duas escolas: se INEP 1 e INEP 2 têm 6 fotos
iguais, isso é UM caso com 6 evidências, não seis casos. Este módulo reagrupa os
grupos em pares `INEP A × INEP B`, junta todas as imagens e os dois PDFs na mesma
linha, aplica os filtros da tela e guarda a marcação de falso positivo.
"""

import io
import json
import os
import re
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from itertools import combinations

import analisar_fase as motor
import classificar_imagem
import geolocalizacao
import marcacoes

DIR_MINIATURAS = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                              "extracted_images")

# "12009679 - AC - BUJARI - ESC MARIA DO CARMO RAMOS - TIPP GESAC.pdf"
_RE_UF = re.compile(r"^[A-Z]{2}$")

# Proporções de foto de câmera/celular (4:3 e 3:4). Serve para separar foto de
# vistoria de screenshot de painel/planilha.
#
# A tolerância é apertada de propósito: a folga precisa ficar abaixo de 0,043, que é a
# distância entre 3:4 (0,750) e a proporção A4 (0,707). Com folga maior, a página
# "Aviso de desativação de escola" (1240x1754) passaria por foto.
_RAZOES_FOTO = (4 / 3, 3 / 4)
_TOLERANCIA_RAZAO = 0.02


def parse_nome_pdf(pdf_filename):
    """
    Extrai INEP, município e nome da escola do nome do arquivo do RDO.

    O padrão é `INEP - UF - MUNICIPIO - ESCOLA - TIPO.pdf` (97% dos arquivos). O nome
    da escola pode conter " - ", então tudo entre o município e o último campo é
    tratado como nome. Nomes fora do padrão (ex.: "EACE - Aviso de desativação")
    devolvem strings vazias em vez de dado errado.
    """
    vazio = {"inep": None, "uf": "", "municipio": "", "escola": ""}
    if not pdf_filename:
        return vazio

    base = pdf_filename[:-4] if pdf_filename.lower().endswith(".pdf") else pdf_filename
    partes = [p.strip() for p in base.split(" - ")]

    if len(partes) < 4 or not partes[0].isdigit() or not _RE_UF.match(partes[1]):
        return vazio

    return {
        "inep": int(partes[0]),
        "uf": partes[1],
        "municipio": partes[2],
        "escola": " - ".join(partes[3:-1]) if len(partes) > 4 else partes[3],
    }


def e_foto_de_camera(largura, altura):
    """Diz se as dimensões têm proporção de foto de câmera (4:3 ou 3:4)."""
    if not largura or not altura:
        return False
    razao = largura / altura
    return any(abs(razao - r) <= _TOLERANCIA_RAZAO for r in _RAZOES_FOTO)


# --------------------------------------------------------------------------- #
# Marcação de falso positivo
# --------------------------------------------------------------------------- #

def _caminho_marcas(run_id):
    return os.path.join(motor.caminho_run(run_id), "falsos_positivos.json")


def ler_marcas(run_id):
    """Lê as marcações de falso positivo de uma execução."""
    caminho = _caminho_marcas(run_id)
    if not os.path.exists(caminho):
        return {}
    try:
        with io.open(caminho, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {}


def marcar(run_id, par_id, falso_positivo):
    """
    Liga/desliga a marcação de falso positivo de um par.

    Fica em arquivo dentro da execução, então a triagem sobrevive a recarregar a
    página e a reiniciar o servidor.
    """
    marcas = ler_marcas(run_id)
    if falso_positivo:
        marcas[par_id] = {"falso_positivo": True,
                          "marcado_em": time.strftime("%Y-%m-%d %H:%M:%S")}
    else:
        marcas.pop(par_id, None)

    os.makedirs(motor.caminho_run(run_id), exist_ok=True)
    with io.open(_caminho_marcas(run_id), "w", encoding="utf-8") as fh:
        json.dump(marcas, fh, ensure_ascii=False, indent=2)
    return marcas


# --------------------------------------------------------------------------- #
# Montagem dos pares
# --------------------------------------------------------------------------- #

def _lado(membro):
    """Dados de exibição de uma escola dentro do par."""
    info = parse_nome_pdf(membro.get("pdf_filename"))
    return {
        "inep": membro.get("inep"),
        "uf": membro.get("uf") or "",
        "municipio": info["municipio"],
        "escola": info["escola"],
        "fornecedor": membro.get("fornecedor") or "",
        "fase": membro.get("fase") or "",
    }


def _caminho_classes(run_id):
    return os.path.join(motor.caminho_run(run_id), "classes_imagens.json")


def classes_da_execucao(run_id, imagens, coordenadas):
    """
    Classe de cada imagem compartilhada (foto de vistoria, print, assinatura…).

    Fica em cache num JSON ao lado da execução: classificar as ~300 imagens de
    uma execução leva segundos, e a tela refaz os pares a cada mudança de filtro.
    Imagens novas são classificadas e acrescentadas sem refazer o resto.
    """
    caminho = _caminho_classes(run_id)
    cache = {}
    if os.path.exists(caminho):
        try:
            with io.open(caminho, encoding="utf-8") as fh:
                cache = json.load(fh)
        except Exception:
            cache = {}
    else:
        # Sem o arquivo local: o banco pode ter a classificação desta execução,
        # e reclassificar exige as miniaturas, que talvez nem estejam aqui.
        try:
            import execucoes_db
            if execucoes_db.disponivel():
                cache = execucoes_db.classes_de(run_id) or {}
        except Exception:
            cache = {}

    faltando = [(sha, thumb) for sha, thumb in imagens.items() if sha not in cache]

    def _classificar(item):
        sha, thumb = item
        if not thumb:
            return sha, classificar_imagem.INDEFINIDO
        return sha, classificar_imagem.classificar(
            os.path.join(DIR_MINIATURAS, thumb),
            tem_coordenada=bool(coordenadas.get(sha)))

    # O custo é quase todo decodificação de JPEG, que solta o GIL: as threads
    # valem a pena. Uma execução grande classifica uma vez só, no primeiro acesso.
    if faltando:
        with ThreadPoolExecutor(max_workers=6) as pool:
            for sha, classe in pool.map(_classificar, faltando):
                cache[sha] = classe

    if faltando:
        try:
            os.makedirs(os.path.dirname(caminho), exist_ok=True)
            with io.open(caminho, "w", encoding="utf-8") as fh:
                json.dump(cache, fh)
        except Exception:
            pass        # sem cache a tela só fica mais lenta; não é motivo de erro
        try:
            import execucoes_db
            if execucoes_db.disponivel():
                meta = motor.carregar_run(run_id, com_grupos=False)
                if meta:
                    execucoes_db.salvar(meta, grupos=None, classes=cache)
        except Exception:
            pass
    return cache


def montar_pares(run_id):
    """
    Reagrupa os grupos da execução em pares `INEP A × INEP B`.

    Um par junta TODAS as imagens que as duas escolas compartilham, com as páginas
    de cada lado e os PDFs envolvidos. Grupos com mais de duas escolas geram uma
    linha por combinação de duas — na prática são poucos (máximo 5 escolas).
    """
    meta = motor.carregar_run(run_id)
    if not meta:
        return None, []

    grupos = meta.pop("grupos", []) or []
    # Conferencia geografica: calculada a parte (geolocalizacao.py) e lida aqui,
    # para a montagem dos pares nao depender do OCR ter rodado.
    geo = geolocalizacao.ler_analise(meta.get("fase", "5"))
    pares = {}

    for g in grupos:
        # Um representante por escola dentro do grupo
        por_inep = {}
        for m in g["membros"]:
            if m.get("inep"):
                por_inep.setdefault(m["inep"], m)

        for inep_a, inep_b in combinations(sorted(por_inep), 2):
            par_id = f"{inep_a}x{inep_b}"
            ma, mb = por_inep[inep_a], por_inep[inep_b]

            par = pares.get(par_id)
            if par is None:
                par = pares[par_id] = {
                    "par_id": par_id,
                    "escola_a": _lado(ma),
                    "escola_b": _lado(mb),
                    "fornecedores": set(),
                    "grupos": [],
                    "imagens": [],
                    "pdfs_a": {},
                    "pdfs_b": {},
                }

            if g.get("fornecedor"):
                par["fornecedores"].update(x.strip() for x in g["fornecedor"].split("/"))
            par["grupos"].append(g["grupo_id"])

            exata = ma["sha256"] == mb["sha256"]
            par["imagens"].append({
                "grupo_id": g["grupo_id"],
                "sha256": ma["sha256"],
                "exata": exata,
                "tipo": "Exata (100%)" if exata else "Visual",
                "largura": ma.get("width"),
                "altura": ma.get("height"),
                "foto_camera": e_foto_de_camera(ma.get("width"), ma.get("height")),
                "thumb_a": ma.get("thumb_url"),
                "thumb_b": mb.get("thumb_url"),
                "pagina_a": ma.get("pagina"),
                "pagina_b": mb.get("pagina"),
            })

            for lado, m in (("pdfs_a", ma), ("pdfs_b", mb)):
                if not m.get("pdf_url"):
                    continue
                info_pdf = parse_nome_pdf(m.get("pdf_filename"))
                par[lado].setdefault(m["pdf_url"], {
                    "pdf_filename": m.get("pdf_filename"),
                    "pdf_url": m.get("pdf_url"),
                    "geo": geo.get(m["pdf_url"]),
                    "inep_no_nome": info_pdf["inep"],
                    # O nome do arquivo carrega o INEP da escola a que ele pertence.
                    # Divergir do INEP do registro significa que o RDO anexado é de
                    # OUTRA escola — é achado por si só, não só imagem repetida.
                    "inep_divergente": bool(info_pdf["inep"]
                                            and info_pdf["inep"] != m.get("inep")),
                    "paginas": set(),
                })["paginas"].add(m.get("pagina"))

    # O que cada imagem compartilhada E. Sem isto, assinatura digitalizada, logo
    # da operadora e print de planilha entram como "duplicata" — eles circulam
    # dentro de um mesmo fornecedor por procedimento, e o filtro por fornecedor
    # nao os pega. Ver classificar_imagem.py.
    distintas = {}
    for par in pares.values():
        for img in par["imagens"]:
            distintas.setdefault(img["sha256"], img.get("thumb_a"))
    coordenadas = geolocalizacao.ler_cache(meta.get("fase", "5"))
    classes = classes_da_execucao(run_id, distintas, coordenadas)

    lista = []
    for par in pares.values():
        imagens = par["imagens"]
        for img in imagens:
            img["classe"] = classes.get(img["sha256"], classificar_imagem.INDEFINIDO)
            img["classe_rotulo"] = classificar_imagem.rotulo(img["classe"])
            img["evidencia"] = classificar_imagem.e_evidencia(img["classe"])
        for lado in ("pdfs_a", "pdfs_b"):
            par[lado] = [{**p, "paginas": sorted(x for x in p["paginas"] if x)}
                         for p in par[lado].values()]

        par["fornecedores"] = sorted(f for f in par["fornecedores"] if f)
        par["grupos"] = sorted(set(par["grupos"]))
        par["qtd_imagens"] = len(imagens)
        par["qtd_exatas"] = sum(1 for i in imagens if i["exata"])
        par["qtd_fotos_camera"] = sum(1 for i in imagens if i["foto_camera"])
        # A contagem que importa: quantas das imagens repetidas sao mesmo foto
        # de vistoria. Zero aqui significa que as escolas so compartilham
        # material de escritorio, e o par nao e achado.
        par["qtd_evidencias"] = sum(1 for i in imagens if i["evidencia"])
        # Imagem que nao deu para classificar — o arquivo da miniatura nao esta
        # nesta maquina. Contada a parte: nao saber o que a imagem e NAO e o
        # mesmo que saber que ela nao e foto.
        par["qtd_indefinidas"] = sum(
            1 for i in imagens if i["classe"] == classificar_imagem.INDEFINIDO)
        # "So material comum" exige certeza: todas classificadas, nenhuma foto.
        par["so_material_comum"] = (par["qtd_evidencias"] == 0
                                    and par["qtd_indefinidas"] == 0)
        par["classes"] = sorted({i["classe"] for i in imagens})
        par["todas_exatas"] = par["qtd_exatas"] == len(imagens)
        par["mesmo_municipio"] = bool(par["escola_a"]["municipio"]) and \
            par["escola_a"]["municipio"] == par["escola_b"]["municipio"]
        par["mesma_uf"] = par["escola_a"]["uf"] == par["escola_b"]["uf"]
        par["pdf_divergente"] = any(p["inep_divergente"]
                                    for p in par["pdfs_a"] + par["pdfs_b"])

        # Fotos tiradas fora do raio da escola, somando os dois lados do par.
        geos = [p["geo"] for p in par["pdfs_a"] + par["pdfs_b"] if p.get("geo")]
        par["fora_do_raio"] = sum(g.get("fora_do_raio", 0) for g in geos)
        par["com_coordenada"] = sum(g.get("com_coordenada", 0) for g in geos)
        par["distancia_max_m"] = max((g.get("distancia_max_m") or 0 for g in geos),
                                     default=0)
        # Os dois lados apontando para o MESMO arquivo é o caso mais grave: não é só
        # foto repetida, é o RDO de uma escola servindo de relatório para a outra.
        par["mesmo_pdf"] = bool(
            {p["pdf_url"] for p in par["pdfs_a"]} & {p["pdf_url"] for p in par["pdfs_b"]})

        lista.append(par)

    aplicar_estado_vivo(lista, run_id)

    # Mais foto de vistoria repetida primeiro: é o caso mais forte. Par que só
    # compartilha material de escritório desce para o fim.
    lista.sort(key=lambda p: (p["qtd_evidencias"], p["qtd_imagens"]), reverse=True)
    return meta, lista


# --------------------------------------------------------------------------- #
# Filtros
# --------------------------------------------------------------------------- #

def aplicar_estado_vivo(pares, run_id=""):
    """
    Escreve em cada par o estado que muda DEPOIS que ele foi montado.

    Existe separada de `montar_pares` por causa da tela de auditoria. Ela nao
    remonta os pares: le um snapshot congelado no instante em que o envio foi
    criado. Congelar o CONTEUDO do par e proposital — ele e a evidencia da
    fiscalizacao e nao pode mudar debaixo de quem audita.

    Congelar o ESTADO, nao. Marcacao, fechamento da montagem e documento sao
    posteriores por definicao: no instante do snapshot nenhum deles existia.
    Com o estado congelado junto, o auditor fechava a montagem, a tela recarrega
    do snapshot e tudo voltava a aparecer como nao marcado. O trabalho era
    gravado — as 161 linhas estavam na tabela — mas sumia da tela.

    Altera os dicts no lugar e devolve a propria lista, por conveniencia.
    """
    # Importado aqui dentro porque auditoria importa este modulo: no topo
    # faria ciclo.
    import auditoria as mod_auditoria

    # Marcacoes da triagem: banco primeiro, com o arquivo antigo de falso
    # positivo entrando como base para nao perder o que ja foi julgado antes de
    # as marcacoes irem para o Supabase.
    marcas = {k: dict(v) for k, v in ler_marcas(run_id).items()}
    for par_id, marca in marcacoes.ler(run_id).items():
        marcas.setdefault(par_id, {}).update(marca)

    ineps_enviados, pares_enviados = marcacoes.ineps_encaminhados()
    concluidos = mod_auditoria.ineps_concluidos()
    docs_por_inep = mod_auditoria.documentos_por_inep()

    for par in pares:
        # O snapshot da auditoria e um par antigo: pode nao ter os campos que
        # o painel passou a montar depois. Sem o get com padrao, um envio de
        # outubro derrubaria a tela com KeyError.
        if not isinstance(par, dict) or "par_id" not in par:
            continue
        esc_a = par.get("escola_a") or {}
        esc_b = par.get("escola_b") or {}

        marca = marcas.get(par["par_id"]) or {}
        par["falso_positivo"] = bool(marca.get("falso_positivo"))
        par["marcado_em"] = marca.get("marcado_em") or marca.get("atualizado_em") or ""
        par["motivo_codigo"] = marca.get("motivo_codigo") or ""
        par["motivo"] = marca.get("motivo") or ""
        # Mae/filho: as duas escolas dividem a mesma estrutura, entao a foto
        # repetida e legitima. Nao e falso positivo — a duplicata existe e esta
        # correta — por isso e um estado separado.
        par["mae_filho"] = bool(marca.get("mae_filho"))
        par["ja_encaminhado"] = bool(
            par["par_id"] in pares_enviados
            or esc_a.get("inep") in ineps_enviados
            or esc_b.get("inep") in ineps_enviados)

        # RDO corrigido: a duplicata existiu e foi resolvida. Estado proprio,
        # independente de falso positivo e de mae/filho.
        par["rdo_corrigido"] = bool(marca.get("rdo_corrigido"))
        par["correcao_codigo"] = marca.get("correcao_codigo") or ""
        par["correcao_obs"] = marca.get("correcao_obs") or ""
        par["correcao_inep"] = marca.get("correcao_inep")
        par["corrigido_em"] = marca.get("corrigido_em") or ""
        # Marcado como corrigido e a mesma imagem voltou a aparecer.
        par["reapareceu_em"] = marca.get("reapareceu_em") or ""

        # Auditoria concluida: o auditor fechou a montagem. NAO liga o toggle
        # de RDO corrigido — um e fato do processo, o outro e julgamento.
        fechamentos = [concluidos.get(e.get("inep")) for e in (esc_a, esc_b)]
        fechamentos = [f for f in fechamentos if f]
        par["auditoria_concluida"] = bool(fechamentos)
        par["fechamento"] = fechamentos[0] if fechamentos else None

        # Documentos que a auditoria anexou para qualquer das duas escolas.
        docs = []
        for lado, esc in (("escola_a", esc_a), ("escola_b", esc_b)):
            for d in docs_por_inep.get(esc.get("inep"), []):
                docs.append({**d, "lado": lado})
        par["documentos"] = docs
        par["qtd_documentos"] = len(docs)

    return pares


def _texto_do_par(par):
    """Todo o texto pesquisável de um par, em minúsculas."""
    partes = [str(par["escola_a"]["inep"]), str(par["escola_b"]["inep"])]
    for lado in ("escola_a", "escola_b"):
        partes += [par[lado]["escola"], par[lado]["municipio"],
                   par[lado]["uf"], par[lado]["fornecedor"]]
    for lado in ("pdfs_a", "pdfs_b"):
        partes += [p["pdf_filename"] or "" for p in par[lado]]
    return " ".join(partes).lower()


def _nomes_pdf(par):
    return " ".join([p["pdf_filename"] or "" for p in par["pdfs_a"] + par["pdfs_b"]]).lower()


def aplicar_filtros(pares, f):
    """
    Filtra a lista de pares conforme os controles da tela.

    :param f: dict com as chaves busca, contem, nao_contem, uf, municipio,
        fornecedor, tipo, falso_positivo, min_imagens, somente_fotos, mesmo_municipio.
    """
    out = pares

    busca = (f.get("busca") or "").strip().lower()
    if busca:
        out = [p for p in out if busca in _texto_do_par(p)]

    contem = (f.get("contem") or "").strip().lower()
    if contem:
        out = [p for p in out if contem in _nomes_pdf(p)]

    nao_contem = (f.get("nao_contem") or "").strip().lower()
    if nao_contem:
        out = [p for p in out if nao_contem not in _nomes_pdf(p)]

    uf = (f.get("uf") or "").strip().upper()
    if uf:
        out = [p for p in out if uf in (p["escola_a"]["uf"], p["escola_b"]["uf"])]

    municipio = (f.get("municipio") or "").strip().lower()
    if municipio:
        out = [p for p in out
               if municipio in (p["escola_a"]["municipio"].lower(),
                                p["escola_b"]["municipio"].lower())]

    fornecedor = (f.get("fornecedor") or "").strip().lower()
    if fornecedor:
        out = [p for p in out
               if any(fornecedor in x.lower() for x in p["fornecedores"])]

    tipo = (f.get("tipo") or "").strip()
    if tipo == "exatas":
        out = [p for p in out if p["todas_exatas"]]
    elif tipo == "visuais":
        out = [p for p in out if not p["todas_exatas"]]

    fp = (f.get("falso_positivo") or "").strip()
    if fp == "ocultar":
        out = [p for p in out if not p["falso_positivo"]]
    elif fp == "somente":
        out = [p for p in out if p["falso_positivo"]]

    # Ja encaminhado para auditoria: quem esta triando nao precisa rever uma
    # escola que ja esta sendo fiscalizada.
    enc = (f.get("encaminhado") or "").strip()
    if enc == "ocultar":
        out = [p for p in out if not p.get("ja_encaminhado")]
    elif enc == "somente":
        out = [p for p in out if p.get("ja_encaminhado")]

    mf = (f.get("mae_filho") or "").strip()
    if mf == "ocultar":
        out = [p for p in out if not p.get("mae_filho")]
    elif mf == "somente":
        out = [p for p in out if p.get("mae_filho")]

    # RDO corrigido sai da lista por padrao — e o "ignorar" pedido para a
    # analise. O dado continua existindo: trocando o filtro ele reaparece, e
    # "so os que voltaram" isola quem disse que corrigiu e nao corrigiu.
    rc = (f.get("rdo_corrigido") or "ocultar").strip()
    if rc == "ocultar":
        out = [p for p in out if not p.get("rdo_corrigido")]
    elif rc == "somente":
        out = [p for p in out if p.get("rdo_corrigido")]
    elif rc == "reapareceu":
        out = [p for p in out if p.get("reapareceu_em")]

    ac = (f.get("auditoria_concluida") or "").strip()
    if ac == "ocultar":
        out = [p for p in out if not p.get("auditoria_concluida")]
    elif ac == "somente":
        out = [p for p in out if p.get("auditoria_concluida")]

    try:
        min_imagens = int(f.get("min_imagens") or 0)
    except (TypeError, ValueError):
        min_imagens = 0
    if min_imagens > 1:
        out = [p for p in out if p["qtd_imagens"] >= min_imagens]

    if str(f.get("somente_fotos") or "").lower() in ("1", "true", "sim"):
        out = [p for p in out if p["qtd_fotos_camera"] > 0]

    mm = (f.get("mesmo_municipio") or "").strip()
    if mm == "sim":
        out = [p for p in out if p["mesmo_municipio"]]
    elif mm == "nao":
        out = [p for p in out if not p["mesmo_municipio"]]

    # Tipo de evidencia. O padrao da tela e "com_foto": par que so compartilha
    # assinatura, logo ou print nao e achado, e eram 38 dos 101 da fase 5.
    # Nada e descartado — "tudo" traz os dois, "sem_foto" isola os excluidos.
    # Na duvida, mostra. Par com imagem que nao deu para classificar continua
    # aparecendo em "so com foto de vistoria": esconder por falta de dado faria
    # um achado real sumir da triagem sem ninguem perceber — e foi o que
    # aconteceu quando as miniaturas de uma execucao se perderam.
    evidencia = (f.get("evidencia") or "").strip()
    if evidencia == "com_foto":
        out = [p for p in out
               if p.get("qtd_evidencias", 0) > 0 or p.get("qtd_indefinidas", 0) > 0]
    elif evidencia == "sem_foto":
        out = [p for p in out if p.get("so_material_comum")]

    gravidade = (f.get("gravidade") or "").strip()
    if gravidade == "fora_do_raio":
        out = [p for p in out if p.get("fora_do_raio")]
    elif gravidade == "mesmo_pdf":
        out = [p for p in out if p["mesmo_pdf"]]
    elif gravidade == "pdf_divergente":
        out = [p for p in out if p["pdf_divergente"]]

    return out


def resumo(pares):
    """Métricas e distribuições para os cartões e gráficos da tela."""
    escolas = set()
    por_fornecedor = defaultdict(int)
    por_uf = defaultdict(int)
    imagens = fotos = exatas = fp = mesmo_pdf = pdf_div = fora_raio = 0
    evidencias = so_material = mae_filho = encaminhados = 0
    corrigidos = concluidos = reapareceram = com_doc = 0

    for p in pares:
        escolas.add(p["escola_a"]["inep"])
        escolas.add(p["escola_b"]["inep"])
        imagens += p["qtd_imagens"]
        fotos += p["qtd_fotos_camera"]
        exatas += p["qtd_exatas"]
        evidencias += p.get("qtd_evidencias", 0)
        if p.get("so_material_comum"):
            so_material += 1
        if p["falso_positivo"]:
            fp += 1
        if p.get("mae_filho"):
            mae_filho += 1
        if p.get("ja_encaminhado"):
            encaminhados += 1
        if p.get("rdo_corrigido"):
            corrigidos += 1
        if p.get("auditoria_concluida"):
            concluidos += 1
        if p.get("reapareceu_em"):
            reapareceram += 1
        if p.get("qtd_documentos"):
            com_doc += 1
        if p.get("mesmo_pdf"):
            mesmo_pdf += 1
        if p.get("pdf_divergente"):
            pdf_div += 1
        if p.get("fora_do_raio"):
            fora_raio += 1
        for nome in p["fornecedores"]:
            por_fornecedor[nome] += 1
        for lado in ("escola_a", "escola_b"):
            if p[lado]["uf"]:
                por_uf[p[lado]["uf"]] += 1

    ordenar = lambda d: sorted(({"nome": k, "valor": v} for k, v in d.items()),
                               key=lambda x: x["valor"], reverse=True)

    return {
        "pares": len(pares),
        "escolas": len(escolas),
        "imagens": imagens,
        "fotos_camera": fotos,
        "exatas": exatas,
        "evidencias": evidencias,
        "so_material_comum": so_material,
        "falsos_positivos": fp,
        "mae_filho": mae_filho,
        "ja_encaminhados": encaminhados,
        "rdo_corrigidos": corrigidos,
        "auditoria_concluidas": concluidos,
        "reapareceram": reapareceram,
        "com_documento": com_doc,
        "pendentes": len(pares) - fp,
        "mesmo_municipio": sum(1 for p in pares if p["mesmo_municipio"]),
        "mesmo_pdf": mesmo_pdf,
        "pdf_divergente": pdf_div,
        "fora_do_raio": fora_raio,
        "por_fornecedor": ordenar(por_fornecedor),
        "por_uf": ordenar(por_uf),
    }


def opcoes_filtro(pares):
    """Valores distintos para popular os seletores da tela."""
    ufs, municipios, fornecedores = set(), set(), set()
    for p in pares:
        for lado in ("escola_a", "escola_b"):
            if p[lado]["uf"]:
                ufs.add(p[lado]["uf"])
            if p[lado]["municipio"]:
                municipios.add(p[lado]["municipio"])
        fornecedores.update(p["fornecedores"])
    return {
        "ufs": sorted(ufs),
        "municipios": sorted(municipios),
        "fornecedores": sorted(fornecedores),
    }
