import re


def mentions(text, value) -> bool:
    """True if `text` contains the number `value`.

    Tolerates formatting: thousands separators are stripped, and trailing-zero
    differences match (1136.7, 1136.70, "$1,136.70" all match 1136.70).
    """
    # Match whole amounts before removing commas so "495.20,378.90" stays two prices.
    for token in re.findall(r"-?(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?", str(text)):
        try:
            if abs(float(token.replace(",", "")) - float(value)) < 1e-6:
                return True
        except ValueError:
            continue
    return False
