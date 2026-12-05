# Usuarios administradores

Este documento NO contiene contraseñas. Las credenciales no se guardan en el repositorio.

## Ambientes

| Ambiente | Rama | `DEFAULT_ADMIN_PASSWORD` |
|---|---|---|
| Desarrollo | `develop` | Se define en Render (opcional) |
| Producción | `main` | **No se define nunca** |

## Creación automática (solo desarrollo)

Al arrancar, la API crea `admin@minisupercuriel.com` y `superadmin@minisupercuriel.com` **solo si**:

1. La variable de entorno `DEFAULT_ADMIN_PASSWORD` está definida (mínimo 8 caracteres).
2. Esos usuarios no existen todavía.

Si la variable no está definida, no se crea ningún usuario. Los usuarios que ya existen
**no se modifican**: cambiar la variable no cambia su contraseña.

## Seed manual (solo desarrollo)

```bash
cd mariam-pos-web-api
DEFAULT_ADMIN_PASSWORD='<contraseña-segura>' SEED_CLIENT_PASSWORD='<opcional>' npm run seed
```

## Producción

- Los administradores se crean y se gestionan manualmente; no hay endpoint público para crearlos.
- Usa contraseñas únicas y fuertes. No reutilices las de desarrollo.
- Si cambias o eliminas un admin, la API no lo recrea mientras `DEFAULT_ADMIN_PASSWORD` no exista en producción.
