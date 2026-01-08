"""
Form Filler module for submitting candidate data to the web form
"""

import requests
import json


def submit_to_form(form_url: str, candidate_data: dict) -> dict:
    """
    Submit candidate data to the web form.

    Args:
        form_url: URL of the form API endpoint (e.g., https://xxxx.ngrok.io/api/submit)
        candidate_data: Dictionary with candidate information

    Returns:
        Response from the server
    """

    # Ensure URL ends with /api/submit
    if not form_url.endswith("/api/submit"):
        form_url = form_url.rstrip("/") + "/api/submit"

    headers = {
        "Content-Type": "application/json"
    }

    try:
        response = requests.post(form_url, headers=headers, json=candidate_data, timeout=30)
        response.raise_for_status()
        return response.json()

    except requests.exceptions.RequestException as e:
        raise Exception(f"Failed to submit form: {str(e)}")


def format_data_for_form(parsed_data: dict) -> dict:
    """
    Format parsed LLM data to match form field requirements.

    Args:
        parsed_data: Raw data from LLM parser

    Returns:
        Formatted data ready for form submission
    """

    return {
        "position": str(parsed_data.get("position", "") or ""),
        "city": str(parsed_data.get("city", "") or ""),
        "salary": str(parsed_data.get("salary", "") or ""),
        "skills": str(parsed_data.get("skills", "") or ""),
        "hasExperience": bool(parsed_data.get("hasExperience", False)),
        "companies": str(parsed_data.get("companies", "") or ""),
        "workPeriod": str(parsed_data.get("workPeriod", "") or ""),
        "isStudent": bool(parsed_data.get("isStudent", False)),
        "age": str(parsed_data.get("age", "") or "")
    }


if __name__ == "__main__":
    # Test with sample data
    test_data = {
        "position": "Software Developer",
        "city": "Kyiv",
        "salary": "3000-4000 USD",
        "skills": "Python, JavaScript, React",
        "hasExperience": True,
        "companies": "TechCorp (2022-2024), StartupXYZ (2019-2022)",
        "workPeriod": "5 years",
        "isStudent": False,
        "age": 28
    }

    formatted = format_data_for_form(test_data)
    print("Formatted data:")
    print(json.dumps(formatted, indent=2))
