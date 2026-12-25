import { open, realpath, stat } from 'fs/promises';
import { isAbsolute, join, relative, sep } from 'path';

type Data = Record<string, any>;
function location(text: string) {
    if (
        !text.startsWith('db://assets/') ||
        /[\\:\x00-\x1f]/.test(text.slice(12)) ||
        text
            .slice(12)
            .split('/')
            .some((s) => !s || s === '..' || s === '.')
    )
        throw new Error('模型必须位于项目 db://assets/ 下');
    return text.slice(12);
}

function inside(root: string, file: string) {
    const rel = relative(root, file);
    return !!rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function gltfSummary(data: Data) {
    const nodes = data.nodes || [];
    const clips = (data.animations || []).map((a: Data) => {
        const lasts = (a.samplers || [])
            .map((s: Data) => data.accessors?.[s.input]?.max?.[0])
            .filter(Number.isFinite);
        return {
            name: a.name || '',
            duration: lasts.length ? lasts.reduce((m: number, x: number) => Math.max(x, m), 0) : null,
        };
    });
    const joints = new Set<number>();
    const skeletons = (data.skins || []).map((s: Data) => {
        const paths = (s.joints || []).map((i: number) => {
            joints.add(i);
            return nodes[i]?.name || String(i);
        });
        return { name: s.name || '', joints: paths };
    });
    const meshes = (data.meshes || []).map((m: Data, i: number) => {
        let triangles = 0;
        for (const p of m.primitives || []) {
            const count = data.accessors?.[p.indices ?? p.attributes?.POSITION]?.count;
            if ((p.mode ?? 4) === 4 && Number.isFinite(count)) triangles += Math.floor(count / 3);
        }
        return { name: m.name || String(i), primitives: m.primitives?.length || 0, triangles };
    });
    const materials = (data.materials || []).map((m: Data) => ({
        name: m.name || '',
        baseTexture: m.pbrMetallicRoughness?.baseColorTexture?.index ?? null,
    }));
    const textures = (data.textures || []).map((t: Data) => ({
        name: t.name || '',
        image: data.images?.[t.source]?.name || null,
    }));
    // glTF has no standard Creator socket type. Only list explicit markers and
    // non-bone attachments to joints, not arbitrary display names.
    const attachments: any[] = [];
    for (const i of joints)
        for (const child of nodes[i]?.children || [])
            if (!joints.has(child))
                attachments.push({
                    bone: nodes[i]?.name || String(i),
                    node: nodes[child]?.name || String(child),
                });
    return {
        source: 'glb-file',
        meshCount: meshes.length,
        meshes,
        animations: clips,
        skeletons,
        hasSkeleton: skeletons.length > 0,
        attachments,
        socketCandidates: nodes.filter((n: any) => /socket|挂点/i.test(n.name || '')).map((n: any) => n.name),
        materials,
        textures,
    };
}

function prefabSummary(list: Data[]) {
    if (!Array.isArray(list) || list[0]?.__type__ !== 'cc.Prefab') throw new Error('不支持的 Prefab 序列化格式');
    const deref = (v: any) => (Number.isInteger(v?.__id__) ? list[v.__id__] : v);
    const ref = (v: any) => deref(v)?.__uuid__ || null;
    const meshes: any[] = [],
        sockets: any[] = [],
        animations: any[] = [],
        materials = new Set<string>(),
        skeletons = new Set<string>();
    for (const comp of list) {
        const name = deref(comp.node)?._name || '';
        if (comp.__type__ === 'cc.MeshRenderer' || comp.__type__ === 'cc.SkinnedMeshRenderer') {
            const slots = (comp._materials || []).map(ref);
            for (const id of slots) if (id) materials.add(id);
            if (ref(comp._skeleton)) skeletons.add(ref(comp._skeleton));
            meshes.push({ node: name, uuid: ref(comp._mesh), slots });
        }
        if (comp.__type__ === 'cc.Animation' || comp.__type__ === 'cc.SkeletalAnimation') {
            for (const clip of comp._clips || []) animations.push({ uuid: ref(clip), node: name });
            for (const socket of comp._sockets || []) {
                const s = deref(socket);
                sockets.push({ path: s?.path || '', node: deref(s?.target)?._name || null });
            }
        }
    }
    return {
        source: 'serialized-prefab',
        meshCount: meshes.length,
        meshes,
        animations,
        sockets,
        hasSkeleton: !!skeletons.size,
        skeletons: [...skeletons],
        materials: [...materials],
        note: '仅列出直接序列化的引用。请使用 node 目标检查解包后的嵌套实例、材质属性和贴图。',
    };
}

export async function inspectAsset(url: string) {
    const info: any = await Editor.Message.request('asset-db', 'query-asset-info', url);
    if (!info?.url) throw new Error('模型未导入或路径无效：' + url);
    const sourceUrl = info.url.replace(/(\.glb)\/[^/]+\.prefab$/i, '$1');
    const rel = location(sourceUrl);
    if (!/\.(glb|prefab)$/i.test(rel)) throw new Error('仅支持 GLB、GLB 的 Prefab 子资源和 .prefab');
    const root = await realpath(Editor.Project.path);
    const path = await realpath(join(root, 'assets', rel));
    if (!inside(join(root, 'assets'), path)) throw new Error('模型路径超出资源目录');
    const meta: any = await Editor.Message.request('asset-db', 'query-asset-meta', sourceUrl);
    const subAssets = Object.values(meta?.subMetas || {}).map((s: any) => ({
        name: s.name,
        uuid: s.uuid,
        type: s.importer,
        ready: !!s.imported,
    }));
    const prefab = subAssets.find((s) => s.type === 'gltf-scene');
    const fileSize = (await stat(path)).size;
    const f = await open(path, 'r');
    try {
        let offset = 0,
            size = fileSize;
        const glb = /\.glb$/i.test(rel);
        if (glb) {
            const header = Buffer.alloc(20);
            await f.read(header, 0, 20, 0);
            if (
                header.toString('ascii', 0, 4) !== 'glTF' ||
                header.readUInt32LE(4) !== 2 ||
                header.readUInt32LE(8) !== fileSize ||
                header.toString('ascii', 16, 20) !== 'JSON'
            )
                throw new Error('GLB 头损坏或非 GLB 2.0');
            offset = 20;
            size = header.readUInt32LE(12);
        }
        if (size > 32 * 1024 * 1024 || size + offset > fileSize) throw new Error('模型元数据超出限制');
        const raw = Buffer.alloc(size);
        const { bytesRead } = await f.read(raw, 0, size, offset);
        if (bytesRead !== size) throw new Error('模型文件读取不完整');
        const doc = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
        const result = glb ? gltfSummary(doc) : prefabSummary(doc);
        return {
            url: sourceUrl,
            uuid: meta?.uuid || info.uuid,
            prefabUuid: glb ? prefab?.uuid || null : info.uuid,
            imported: !!meta?.imported,
            subAssets,
            ...result,
        };
    } finally {
        await f.close();
    }
}
