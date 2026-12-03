-- ---------------------------------------------------------------------------
-- RDO Corrigido e fechamento de montagem
--
-- Cole no SQL Editor do projeto RDO Escolas Sisop e execute. Pode rodar mais de
-- uma vez.
--
-- SO ACRESCENTA. Nenhum DROP, nenhum UPDATE, nenhuma linha reescrita: as
-- marcacoes de falso positivo e mae/filho que ja existem continuam intactas,
-- com os mesmos valores. As colunas novas nascem com o padrao e nada mais.
-- ---------------------------------------------------------------------------

-- 1. O toggle "RDO Corrigido" no painel de duplicatas.
--
-- Fica ao lado de falso_positivo e mae_filho, nao no lugar deles: sao coisas
-- diferentes. Falso positivo diz que o sistema errou; mae/filho, que a
-- duplicata e legitima; RDO corrigido, que ela existia e foi resolvida.
alter table public.duplicatas_marcacoes
    add column if not exists rdo_corrigido   boolean not null default false,
    add column if not exists correcao_codigo text,      -- validacao da sala tecnica
    add column if not exists correcao_obs    text,      -- observacao de quem marcou
    add column if not exists correcao_inep   bigint,    -- qual das duas escolas foi corrigida
    add column if not exists corrigido_em    timestamptz,
    add column if not exists corrigido_por   text,
    -- Marcado como corrigido, mas a varredura seguinte achou a MESMA imagem nos
    -- mesmos INEPs: a correcao nao aconteceu. Guardado em vez de descartado.
    add column if not exists reapareceu_em   timestamptz,
    add column if not exists reapareceu_run  text;

create index if not exists idx_marc_corrigido
    on public.duplicatas_marcacoes (rdo_corrigido);
-- Para a varredura perguntar "este par ja foi corrigido?" sem varrer a tabela.
create index if not exists idx_marc_par
    on public.duplicatas_marcacoes (par_id);

-- 2. A validacao da sala tecnica no documento anexado na auditoria.
alter table public.auditoria_documentos
    add column if not exists validacao_codigo text,
    add column if not exists validacao_obs    text;

-- 3. Fechamento da montagem, uma linha por escola dentro do envio.
--
-- Separado dos documentos porque sao fatos distintos: anexar o parecer e um
-- evento, declarar a montagem fechada e outro. E o fechamento e o que o painel
-- de duplicatas le para mostrar "auditoria concluida" — sem ligar o toggle de
-- RDO corrigido, que continua sendo julgamento de quem revisa.
create table if not exists public.auditoria_fechamentos (
    envio_id         text not null,
    inep             bigint not null,
    par_id           text,
    validacao_codigo text,
    validacao_obs    text,
    doc_id           text,
    fechado_em       timestamptz not null default now(),
    fechado_por      text,
    primary key (envio_id, inep)
);

create index if not exists idx_fech_inep  on public.auditoria_fechamentos (inep);
create index if not exists idx_fech_envio on public.auditoria_fechamentos (envio_id);

alter table public.auditoria_fechamentos enable row level security;
