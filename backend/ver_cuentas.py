"""Muestra el contenido descifrado del archivo `data/cuentas`.   Uso:  python backend/ver_cuentas.py"""

import sys

import accounts_registry


def main() -> int:
    try:
        accounts = accounts_registry.load_accounts()
    except Exception as exc:
        print(f"No se pudo leer 'cuentas': {exc}")
        return 1
    if not accounts:
        print("Todavía no hay cuentas registradas.")
        return 0
    print(f"{'USUARIO':<22}{'CORREO':<32}{'ACCESOS':<9}ÚLTIMO ACCESO (UTC)")
    for entry in sorted(accounts.values(), key=lambda e: e.get("last_login", ""), reverse=True):
        print(f"{entry.get('username', ''):<22}{entry.get('email', ''):<32}{entry.get('logins', 0):<9}{entry.get('last_login', '')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
